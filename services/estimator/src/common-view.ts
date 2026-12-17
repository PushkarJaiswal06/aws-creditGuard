import {
  ContractValidationError,
  SCHEMA_VERSION_V1,
  parseCommonIncidentBoard,
  parseCommonIncidentEntry,
  type AccountMode,
  type CommonIncidentBoard,
  type CommonIncidentEntry,
  type Ec2IncidentAssessment,
  type Evidence,
  type Forecast,
  type ReadOnlyIncidentAssessment,
} from '@credit-guard/contracts';
import {
  LIVESTREAM_EC2_RESOURCE_ID,
  REHEARSAL_EC2_RESOURCE_ID,
  WINTER_FEST_REHEARSAL_TARGET,
  buildLambdaConfigFixture,
  buildPaginatedSpikeGetMetricDataPages,
  buildWinterFestEc2FixtureMappings,
  buildWinterFestEc2StateEvents,
  collectEc2CreationEvents,
  createFixtureLambdaConfigClient,
  createPaginatedFixtureCloudWatchClient,
} from '@credit-guard/collectors';
import { evaluateEc2CreationIncident } from './ec2-detector.js';
import {
  REHEARSAL_LAMBDA_ID,
  WINTER_FEST_ACCOUNT,
  WINTER_FEST_REGION,
  buildFreeFundingDepletionEarlier,
  buildPaidFundingZeroCredit,
  buildRehearsalWorkloadIntent,
} from './fixtures.js';
import type { AdditionalServiceUsage } from './forecaster.js';
import { evaluateReadOnlyLambdaIncident } from './incident-entry.js';
import {
  ZERO_USD,
  addRational,
  compareRational,
  divRational,
  formatExactDecimal,
  mulRational,
  rationalFromDecimal,
  toMoney,
} from './money.js';
import { runLocalReplay, type ReplayCheckpointReport } from './replay.js';

function addMinutesIso(isoUtc: string, minutes: number): string {
  return new Date(Date.parse(isoUtc) + minutes * 60_000).toISOString();
}

export function toCommonIncidentFromEc2(
  assessment: Ec2IncidentAssessment,
  horizonHours = '18',
): CommonIncidentEntry {
  const inv = assessment.inventoryItem;
  const nextCheckUtc = addMinutesIso(assessment.lastObservedUtc, 5);
  const timeline = [
    {
      utc: inv.firstEventAtUtc,
      stage: 'observe' as const,
      summary: `EC2 '${inv.currentState}' creation event emitted (${inv.instanceSpecs.instanceType}, ${inv.instanceSpecs.rootDeviceType})`,
      isSynthetic: assessment.isSynthetic,
    },
    {
      utc: inv.inventoryRecordedAtUtc,
      stage: 'investigate' as const,
      summary: `Priced inventory ${inv.inventoryId} recorded (event->arrival ${inv.timing.eventToArrivalSeconds}s, arrival->inventory ${inv.timing.arrivalToInventorySeconds}s, ${inv.duplicateEventsCollapsed} duplicate(s) collapsed)`,
      isSynthetic: assessment.isSynthetic,
    },
    {
      utc: assessment.lastObservedUtc,
      stage: 'decide' as const,
      summary: assessment.proposalDecisionReason,
      isSynthetic: assessment.isSynthetic,
    },
  ];

  const runningHourly = rationalFromDecimal(inv.totalHourlyRunningUsd.exactUsd);
  const horizonRat = rationalFromDecimal(horizonHours);
  if (compareRational(horizonRat, ZERO_USD) <= 0) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'toCommonIncidentFromEc2',
      'horizonHours must be positive',
      [{ path: 'horizonHours', message: 'Expected positive horizonHours' }],
    );
  }
  const projectedGross = toMoney(mulRational(runningHourly, horizonRat));

  return parseCommonIncidentEntry({
    schemaVersion: SCHEMA_VERSION_V1,
    scenarioId: 'S01',
    incidentId: assessment.incidentId,
    dedupeKey: assessment.dedupeKey,
    accountAlias: assessment.accountAlias,
    region: assessment.region,
    resourceId: assessment.resourceId,
    service: 'aws-ec2',
    incidentClass: 'ec2-forgotten-instance',
    status: assessment.status,
    severity: assessment.severity,
    isSynthetic: assessment.isSynthetic,
    signalSource: 'ec2-lifecycle-event',
    timestamps: {
      eventAtUtc: inv.firstEventAtUtc,
      receivedAtUtc: inv.firstReceivedAtUtc,
      recordedAtUtc: inv.inventoryRecordedAtUtc,
      eventToArrivalSeconds: inv.timing.eventToArrivalSeconds,
      arrivalToInventorySeconds: inv.timing.arrivalToInventorySeconds,
      lastObservedUtc: assessment.lastObservedUtc,
      nextCheckUtc,
    },
    coverage: {
      status: inv.coverageStatus,
      priceVersion: inv.priceVersion,
      missingCoverageReasons: inv.missingPrices.map((p) => `Missing EC2 rate: ${p}`),
    },
    costImpact: {
      observedHourlyCostUsd: inv.totalHourlyRunningUsd,
      residualHourlyCostUsd: inv.residualHourlyStoppedUsd,
      projectedHorizonGrossUsd:
        assessment.proposal?.expectedEffects.baselineHorizonCostUsd ?? projectedGross,
      modeledAvoidableSpendUsd:
        assessment.proposal?.expectedEffects.estimatedAvoidableCostUsd ?? null,
      horizonHours: assessment.proposal?.expectedEffects.horizonHours ?? horizonHours,
      usageBasis: 'observed-lifecycle',
      projectionBasis: 'modeled-projection',
      avoidableSpendBasis: 'modeled-avoidable-cost',
    },
    pendingDecision: {
      action: assessment.proposal ? 'stop-ec2-instance' : null,
      proposalId: assessment.proposal?.proposalId ?? null,
      proposalDigest: assessment.proposal?.proposalDigest ?? null,
      dryRun: assessment.proposal?.dryRun ?? true,
      mode: 'ask',
      decisionReason: assessment.proposalDecisionReason,
      residualChargesNote: assessment.proposal?.expectedEffects.residualChargesNote ?? null,
      undoLimitsNote: assessment.proposal?.expectedEffects.undoLimitsNote ?? null,
    },
    explanation: assessment.explanation,
    evidenceIds: assessment.evidence.map((e) => e.evidenceId),
    timeline,
  });
}

export function toCommonIncidentFromLambda(
  assessment: ReadOnlyIncidentAssessment,
): CommonIncidentEntry {
  const inc = assessment.incident;
  const cmp = inc.baselineComparison;
  const nextCheckUtc = addMinutesIso(assessment.sourceTimestamps.referenceUtc, 5);
  const residualHourly =
    assessment.proposal !== null
      ? toMoney(
          divRational(
            rationalFromDecimal(
              assessment.proposal.expectedEffects.cappedHorizonResidualCostUsd.exactUsd,
            ),
            rationalFromDecimal(assessment.proposal.expectedEffects.horizonHours),
          ),
        )
      : cmp.observedHourlyCostUsd;

  const missingCoverageReasons = [
    ...assessment.missingCoverage.staleReasons,
    ...assessment.missingCoverage.missingPrices.map((p) => `Missing Lambda rate: ${p}`),
  ];

  const timeline = [
    {
      utc: assessment.sourceTimestamps.collectedAtUtc,
      stage: 'observe' as const,
      summary: `Collected ${assessment.collection.acceptedObservationCount} CloudWatch bucket observation(s) across ${assessment.collection.pagesFetched} page(s) (meterCoverage=${assessment.missingCoverage.meterCoverageStatus})`,
      isSynthetic: assessment.isSynthetic,
    },
    {
      utc: assessment.sourceTimestamps.lambdaConfigObservedAtUtc,
      stage: 'investigate' as const,
      summary: `Inspected Lambda runtime config (${assessment.scope.architecture}, ${assessment.scope.allocatedMemoryMb} MiB, effectiveSince=${assessment.sourceTimestamps.lambdaConfigLastModifiedUtc ?? 'unknown'})`,
      isSynthetic: assessment.isSynthetic,
    },
    {
      utc: assessment.sourceTimestamps.referenceUtc,
      stage: 'decide' as const,
      summary: assessment.proposalDecisionReason,
      isSynthetic: assessment.isSynthetic,
    },
  ];

  return parseCommonIncidentEntry({
    schemaVersion: SCHEMA_VERSION_V1,
    scenarioId: 'S02',
    incidentId: inc.incidentId,
    dedupeKey: inc.dedupeKey,
    accountAlias: inc.accountAlias,
    region: inc.region,
    resourceId: inc.resourceId,
    service: 'aws-lambda',
    incidentClass: 'lambda-usage-spike',
    status: inc.status,
    severity: inc.severity,
    isSynthetic: assessment.isSynthetic,
    signalSource: 'cloudwatch-sweep',
    timestamps: {
      eventAtUtc: assessment.sourceTimestamps.firstUsageBucketStartUtc,
      receivedAtUtc: assessment.sourceTimestamps.collectedAtUtc,
      recordedAtUtc: assessment.sourceTimestamps.referenceUtc,
      eventToArrivalSeconds: assessment.sourceTimestamps.collectionLagSeconds,
      arrivalToInventorySeconds: 0,
      lastObservedUtc: inc.lastObservedUtc,
      nextCheckUtc,
    },
    coverage: {
      status: assessment.missingCoverage.priceCoverageStatus,
      priceVersion: inc.priceVersion,
      missingCoverageReasons,
    },
    costImpact: {
      observedHourlyCostUsd: cmp.observedHourlyCostUsd,
      residualHourlyCostUsd: residualHourly,
      projectedHorizonGrossUsd: cmp.projectedHorizonGrossCostUsd,
      modeledAvoidableSpendUsd:
        assessment.proposal?.expectedEffects.estimatedAvoidableCostUsd ?? null,
      horizonHours:
        assessment.proposal?.expectedEffects.horizonHours ??
        String(assessment.proposalHorizonHours),
      usageBasis: 'observed-usage',
      projectionBasis: 'modeled-projection',
      avoidableSpendBasis: 'modeled-avoidable-cost',
    },
    pendingDecision: {
      action: assessment.proposal ? 'set-lambda-concurrency-cap' : null,
      proposalId: assessment.proposal?.proposalId ?? null,
      proposalDigest: assessment.proposal?.proposalDigest ?? null,
      dryRun: assessment.proposal?.dryRun ?? true,
      mode: 'ask',
      decisionReason: assessment.proposalDecisionReason,
      residualChargesNote: assessment.proposal?.expectedEffects.residualChargesNote ?? null,
      undoLimitsNote: assessment.proposal?.expectedEffects.undoLimitsNote ?? null,
    },
    explanation: inc.explanation,
    evidenceIds: inc.evidenceIds,
    timeline,
  });
}

export function toCommonIncidentFromSeededReplay(
  replay: ReplayCheckpointReport,
  referenceUtc: string,
): CommonIncidentEntry {
  const run2 = replay.run2PostRehearsal;
  const inc = run2.incident;
  const prop = run2.proposal;
  const cappedHourlyRational = divRational(
    rationalFromDecimal(prop.expectedEffects.cappedHorizonResidualCostUsd.exactUsd),
    rationalFromDecimal(prop.expectedEffects.horizonHours),
  );
  return parseCommonIncidentEntry({
    schemaVersion: SCHEMA_VERSION_V1,
    scenarioId: 'S02',
    incidentId: `${inc.incidentId}-seeded`,
    dedupeKey: `${inc.dedupeKey}:seeded-replay`,
    accountAlias: inc.accountAlias,
    region: inc.region,
    resourceId: inc.resourceId,
    service: 'aws-lambda',
    incidentClass: 'lambda-usage-spike',
    status: inc.status,
    severity: inc.severity,
    isSynthetic: true,
    signalSource: 'synthetic-replay',
    timestamps: {
      eventAtUtc: inc.firstObservedUtc,
      receivedAtUtc: inc.lastObservedUtc,
      recordedAtUtc: referenceUtc,
      eventToArrivalSeconds: 30,
      arrivalToInventorySeconds: 0,
      lastObservedUtc: inc.lastObservedUtc,
      nextCheckUtc: addMinutesIso(referenceUtc, 5),
    },
    coverage: {
      status: 'complete',
      priceVersion: inc.priceVersion,
      missingCoverageReasons: [],
    },
    costImpact: {
      observedHourlyCostUsd: inc.baselineComparison.observedHourlyCostUsd,
      residualHourlyCostUsd: toMoney(cappedHourlyRational),
      projectedHorizonGrossUsd: prop.expectedEffects.baselineHorizonCostUsd,
      modeledAvoidableSpendUsd: prop.expectedEffects.estimatedAvoidableCostUsd,
      horizonHours: prop.expectedEffects.horizonHours,
      usageBasis: 'observed-usage',
      projectionBasis: 'modeled-projection',
      avoidableSpendBasis: 'modeled-avoidable-cost',
    },
    pendingDecision: {
      action: prop.action,
      proposalId: prop.proposalId,
      proposalDigest: prop.proposalDigest,
      dryRun: prop.dryRun,
      mode: prop.mode,
      decisionReason: inc.explanation,
      residualChargesNote: prop.expectedEffects.residualChargesNote,
      undoLimitsNote: prop.expectedEffects.undoLimitsNote,
    },
    explanation: inc.explanation,
    evidenceIds: inc.evidenceIds,
    timeline: [
      {
        utc: inc.firstObservedUtc,
        stage: 'observe',
        summary: 'Seeded synthetic Lambda spike observed post-rehearsal',
        isSynthetic: true,
      },
      {
        utc: referenceUtc,
        stage: 'decide',
        summary: inc.explanation,
        isSynthetic: true,
      },
    ],
  });
}

export function buildCommonIncidentBoard(params: {
  readonly accountAlias: string;
  readonly accountMode: AccountMode;
  readonly generatedAtUtc: string;
  readonly isSynthetic: boolean;
  readonly ec2Assessments: readonly Ec2IncidentAssessment[];
  readonly lambdaAssessments: readonly ReadOnlyIncidentAssessment[];
  readonly extraEntries?: readonly CommonIncidentEntry[];
  readonly extraEvidence?: readonly Evidence[];
  readonly avoidableHorizonHours?: string;
  readonly fundingForecast: Forecast | null;
}): CommonIncidentBoard {
  for (const ec2 of params.ec2Assessments) {
    if (ec2.accountAlias !== params.accountAlias) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'ScopeMismatch',
        `EC2 assessment accountAlias '${ec2.accountAlias}' does not match board accountAlias '${params.accountAlias}'`,
        [{ path: 'accountAlias', message: 'EC2 assessment accountAlias mismatch' }],
      );
    }
  }
  for (const lam of params.lambdaAssessments) {
    if (lam.scope.accountAlias !== params.accountAlias) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'ScopeMismatch',
        `Lambda assessment accountAlias '${lam.scope.accountAlias}' does not match board accountAlias '${params.accountAlias}'`,
        [{ path: 'accountAlias', message: 'Lambda assessment accountAlias mismatch' }],
      );
    }
  }
  for (const extra of params.extraEntries ?? []) {
    if (extra.accountAlias !== params.accountAlias) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'ScopeMismatch',
        `Extra entry accountAlias '${extra.accountAlias}' does not match board accountAlias '${params.accountAlias}'`,
        [{ path: 'accountAlias', message: 'Extra entry accountAlias mismatch' }],
      );
    }
  }
  if (params.fundingForecast !== null) {
    if (params.fundingForecast.accountAlias !== params.accountAlias) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'ScopeMismatch',
        `fundingForecast accountAlias '${params.fundingForecast.accountAlias}' does not match board accountAlias '${params.accountAlias}'`,
        [{ path: 'fundingForecast.accountAlias', message: 'fundingForecast accountAlias mismatch' }],
      );
    }
    if (params.fundingForecast.accountMode !== params.accountMode) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'ScopeMismatch',
        `fundingForecast accountMode '${params.fundingForecast.accountMode}' does not match board accountMode '${params.accountMode}'`,
        [{ path: 'fundingForecast.accountMode', message: 'fundingForecast accountMode mismatch' }],
      );
    }
  }

  const items: CommonIncidentEntry[] = [
    ...params.ec2Assessments.map((ec2) => toCommonIncidentFromEc2(ec2)),
    ...params.lambdaAssessments.map((lam) => toCommonIncidentFromLambda(lam)),
    ...(params.extraEntries ?? []),
  ];

  const isSynthetic =
    params.isSynthetic ||
    items.some((item) => item.isSynthetic) ||
    params.ec2Assessments.some((ec2) => ec2.isSynthetic);

  const evidenceMap = new Map<string, Evidence>();
  for (const ec2 of params.ec2Assessments) {
    for (const ev of ec2.evidence) {
      evidenceMap.set(ev.evidenceId, ev);
    }
  }
  for (const lam of params.lambdaAssessments) {
    for (const ev of lam.evidence) {
      evidenceMap.set(ev.evidenceId, ev);
    }
  }
  for (const ev of params.extraEvidence ?? []) {
    if (ev.accountAlias !== params.accountAlias) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'ScopeMismatch',
        `Extra evidence '${ev.evidenceId}' accountAlias '${ev.accountAlias}' does not match board accountAlias '${params.accountAlias}'`,
        [{ path: 'extraEvidence', message: 'Extra evidence accountAlias mismatch' }],
      );
    }
    evidenceMap.set(ev.evidenceId, ev);
  }

  const summaryByResource = new Map<
    string,
    {
      readonly signalSource: CommonIncidentEntry['signalSource'];
      readonly burnExact: string;
      readonly avoidableExact: string | null;
      readonly horizonHours: string;
    }
  >();
  let awaitingApprovalCount = 0;
  let protectedPreservedCount = 0;
  let insufficientEvidenceCount = 0;

  for (const item of items) {
    const scopeKey = `${item.accountAlias}::${item.region}::${item.service}::${item.resourceId}`;
    const existing = summaryByResource.get(scopeKey);
    if (
      existing === undefined ||
      (existing.signalSource === 'synthetic-replay' && item.signalSource !== 'synthetic-replay')
    ) {
      summaryByResource.set(scopeKey, {
        signalSource: item.signalSource,
        burnExact: item.costImpact.observedHourlyCostUsd.exactUsd,
        avoidableExact: item.costImpact.modeledAvoidableSpendUsd?.exactUsd ?? null,
        horizonHours: item.costImpact.horizonHours,
      });
    }
    if (item.status === 'awaiting-approval') {
      awaitingApprovalCount += 1;
    } else if (item.status === 'protected-preserved') {
      protectedPreservedCount += 1;
    } else if (item.status === 'insufficient-evidence') {
      insufficientEvidenceCount += 1;
    }
  }

  const avoidableHorizons = [...summaryByResource.values()]
    .filter((entry) => entry.avoidableExact !== null)
    .map((entry) => entry.horizonHours);

  let targetHorizonStr = params.avoidableHorizonHours;
  if (targetHorizonStr === undefined && avoidableHorizons.length > 0) {
    let minRat = rationalFromDecimal(avoidableHorizons[0]!);
    let minStr = avoidableHorizons[0]!;
    for (const hStr of avoidableHorizons.slice(1)) {
      const hRat = rationalFromDecimal(hStr);
      if (compareRational(hRat, minRat) < 0) {
        minRat = hRat;
        minStr = hStr;
      }
    }
    targetHorizonStr = minStr;
  }
  const targetHorizonRat =
    targetHorizonStr !== undefined ? rationalFromDecimal(targetHorizonStr) : null;
  if (targetHorizonRat !== null && compareRational(targetHorizonRat, ZERO_USD) <= 0) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'CommonIncidentBoard',
      'avoidableHorizonHours must be positive',
      [{ path: 'avoidableHorizonHours', message: 'Expected positive horizon hours' }],
    );
  }

  let totalObservedBurn = ZERO_USD;
  let totalAvoidable = ZERO_USD;
  for (const entry of summaryByResource.values()) {
    totalObservedBurn = addRational(totalObservedBurn, rationalFromDecimal(entry.burnExact));
    if (entry.avoidableExact !== null) {
      const entryAvoidable = rationalFromDecimal(entry.avoidableExact);
      if (targetHorizonRat !== null) {
        const entryHorizonRat = rationalFromDecimal(entry.horizonHours);
        if (compareRational(entryHorizonRat, targetHorizonRat) === 0) {
          totalAvoidable = addRational(totalAvoidable, entryAvoidable);
        } else {
          const hourlySavings = divRational(entryAvoidable, entryHorizonRat);
          totalAvoidable = addRational(
            totalAvoidable,
            mulRational(hourlySavings, targetHorizonRat),
          );
        }
      } else {
        totalAvoidable = addRational(totalAvoidable, entryAvoidable);
      }
    }
  }

  return parseCommonIncidentBoard({
    schemaVersion: SCHEMA_VERSION_V1,
    generatedAtUtc: params.generatedAtUtc,
    accountAlias: params.accountAlias,
    accountMode: params.accountMode,
    isSynthetic,
    items,
    ec2Inventory: params.ec2Assessments.map((a) => a.inventoryItem),
    evidence: [...evidenceMap.values()],
    fundingForecast: params.fundingForecast,
    summary: {
      totalIncidents: items.length,
      awaitingApprovalCount,
      protectedPreservedCount,
      insufficientEvidenceCount,
      totalObservedHourlyBurnUsd: toMoney(totalObservedBurn),
      totalModeledAvoidableSpendUsd: toMoney(totalAvoidable),
      ...(targetHorizonStr !== undefined ? { avoidableSpendHorizonHours: targetHorizonStr } : {}),
    },
  });
}

export interface Dec17CommonMilestoneReport {
  readonly freeBoard: CommonIncidentBoard;
  readonly paidBoard: CommonIncidentBoard;
}

export async function runDec17MilestoneCommonView(): Promise<Dec17CommonMilestoneReport> {
  const refUtc = '2026-12-18T22:16:00Z';
  const ec2Events = buildWinterFestEc2StateEvents();
  const ec2Mappings = buildWinterFestEc2FixtureMappings();

  const ec2RehearsalCollected = await collectEc2CreationEvents({
    events: ec2Events.rehearsalEvents,
    accountAlias: WINTER_FEST_ACCOUNT,
    region: WINTER_FEST_REGION,
    instanceMappings: ec2Mappings,
    receivedAtByEventId: ec2Events.receivedAtByEventId,
    defaultReceivedAtUtc: '2026-12-18T18:00:20Z',
    isSynthetic: true,
  });

  const ec2RehearsalAssessment = evaluateEc2CreationIncident({
    observations: ec2RehearsalCollected.observations,
    priorDuplicatesCollapsed: ec2RehearsalCollected.duplicateEventsCollapsed,
    additionalEvidence: ec2RehearsalCollected.evidence,
    inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
    referenceUtc: refUtc,
    horizonHours: 18,
    intent: {
      schemaVersion: SCHEMA_VERSION_V1,
      intentRevision: 1,
      accountAlias: WINTER_FEST_ACCOUNT,
      region: WINTER_FEST_REGION,
      resourceId: REHEARSAL_EC2_RESOURCE_ID,
      service: 'aws-ec2',
      protectionStatus: 'opted-in',
      protectedWindows: [{ startUtc: '2026-12-18T18:00:00Z', endUtc: '2026-12-18T21:00:00Z' }],
      plannedWorkWindows: [{ startUtc: '2026-12-18T16:00:00Z', endUtc: '2026-12-18T17:30:00Z' }],
      optedInActions: ['stop-ec2-instance'],
      expectedState: 'stopped',
      updatedBy: 'winter-fest-tech-lead',
      updatedAtUtc: '2026-12-18T15:00:00Z',
    },
  });

  const ec2ProtectedCollected = await collectEc2CreationEvents({
    events: ec2Events.protectedLiveEvents,
    accountAlias: WINTER_FEST_ACCOUNT,
    region: WINTER_FEST_REGION,
    instanceMappings: ec2Mappings,
    receivedAtByEventId: ec2Events.receivedAtByEventId,
    defaultReceivedAtUtc: '2026-12-18T18:10:20Z',
    isSynthetic: true,
  });

  const ec2ProtectedAssessment = evaluateEc2CreationIncident({
    observations: ec2ProtectedCollected.observations,
    priorDuplicatesCollapsed: ec2ProtectedCollected.duplicateEventsCollapsed,
    additionalEvidence: ec2ProtectedCollected.evidence,
    inventoryRecordedAtUtc: '2026-12-18T18:10:22Z',
    referenceUtc: refUtc,
    horizonHours: 18,
    intent: {
      schemaVersion: SCHEMA_VERSION_V1,
      intentRevision: 1,
      accountAlias: WINTER_FEST_ACCOUNT,
      region: WINTER_FEST_REGION,
      resourceId: LIVESTREAM_EC2_RESOURCE_ID,
      service: 'aws-ec2',
      protectionStatus: 'protected',
      protectedWindows: [{ startUtc: '2026-12-18T18:00:00Z', endUtc: '2026-12-18T21:00:00Z' }],
      plannedWorkWindows: [],
      optedInActions: [],
      expectedState: 'running',
      updatedBy: 'winter-fest-tech-lead',
      updatedAtUtc: '2026-12-18T15:00:00Z',
    },
  });

  const postPages = buildPaginatedSpikeGetMetricDataPages({
    baseHourUtc: '2026-12-18T22:00:00Z',
    bucketCount: 3,
    includeDuplicateInPage2: true,
  });
  const rehearsalIntent = buildRehearsalWorkloadIntent({
    referenceUtc: refUtc,
    protectionStatus: 'opted-in',
    resourceId: REHEARSAL_LAMBDA_ID,
  });
  const postWindow = { startUtc: '2026-12-18T22:00:00Z', endUtc: '2026-12-18T22:15:00Z' } as const;

  const ec2CombinedBurnRat = addRational(
    rationalFromDecimal(ec2RehearsalAssessment.inventoryItem.totalHourlyRunningUsd.exactUsd),
    rationalFromDecimal(ec2ProtectedAssessment.inventoryItem.totalHourlyRunningUsd.exactUsd),
  );
  const ec2AdditionalUsage: AdditionalServiceUsage[] = [
    {
      service: 'aws-ec2',
      description: 'EC2 S01 creation burn (rehearsal t3.medium + protected m6i.large)',
      uncoveredEstimatedUsd: '0.00',
      projectedHourlyBurnUsd: formatExactDecimal(ec2CombinedBurnRat),
    },
  ];

  const freeFundingWithEc2 = {
    ...buildFreeFundingDepletionEarlier(refUtc),
    eligibleServices: ['aws-lambda' as const, 'aws-ec2' as const],
  };

  const lambdaFree = await evaluateReadOnlyLambdaIncident({
    cloudWatchClient: createPaginatedFixtureCloudWatchClient(postPages),
    lambdaConfigClient: createFixtureLambdaConfigClient(buildLambdaConfigFixture()),
    functionName: WINTER_FEST_REHEARSAL_TARGET.functionName,
    intent: rehearsalIntent,
    funding: freeFundingWithEc2,
    queryWindow: postWindow,
    collectedAtUtc: refUtc,
    forecastHorizon: { startUtc: refUtc, endUtc: '2026-12-19T10:16:00Z' },
    additionalServiceUsage: ec2AdditionalUsage,
  });

  const lambdaPaid = await evaluateReadOnlyLambdaIncident({
    cloudWatchClient: createPaginatedFixtureCloudWatchClient(postPages),
    lambdaConfigClient: createFixtureLambdaConfigClient(buildLambdaConfigFixture()),
    functionName: WINTER_FEST_REHEARSAL_TARGET.functionName,
    intent: rehearsalIntent,
    funding: buildPaidFundingZeroCredit(),
    queryWindow: postWindow,
    collectedAtUtc: refUtc,
    forecastHorizon: { startUtc: refUtc, endUtc: '2026-12-21T22:16:00Z' },
    additionalServiceUsage: ec2AdditionalUsage,
  });

  const replayReport = runLocalReplay();
  const seededEntry = toCommonIncidentFromSeededReplay(replayReport, refUtc);

  const freeBoard = buildCommonIncidentBoard({
    accountAlias: WINTER_FEST_ACCOUNT,
    accountMode: 'free',
    generatedAtUtc: refUtc,
    isSynthetic: true,
    ec2Assessments: [ec2RehearsalAssessment, ec2ProtectedAssessment],
    lambdaAssessments: [lambdaFree],
    extraEntries: [seededEntry],
    extraEvidence: replayReport.run2PostRehearsal.evidence,
    fundingForecast: lambdaFree.forecast,
  });

  const paidBoard = buildCommonIncidentBoard({
    accountAlias: WINTER_FEST_ACCOUNT,
    accountMode: 'paid',
    generatedAtUtc: refUtc,
    isSynthetic: true,
    ec2Assessments: [ec2RehearsalAssessment, ec2ProtectedAssessment],
    lambdaAssessments: [lambdaPaid],
    extraEntries: [seededEntry],
    extraEvidence: replayReport.run2PostRehearsal.evidence,
    fundingForecast: lambdaPaid.forecast,
  });

  return { freeBoard, paidBoard };
}

export function formatCommonIncidentBoardMarkdown(report: Dec17CommonMilestoneReport): string {
  const lines: string[] = [
    '# Credit Guard · Common Incident View (EC2 S01 Creation + Lambda S02 Usage)',
    `Account: ${report.freeBoard.accountAlias} | Generated: ${report.freeBoard.generatedAtUtc} | Incidents: ${report.freeBoard.summary.totalIncidents}`,
    `- Unique-Resource Observed Hourly Burn: $${report.freeBoard.summary.totalObservedHourlyBurnUsd.displayUsd}/hr | Unique-Resource Modeled Avoidable (${report.freeBoard.summary.avoidableSpendHorizonHours ?? '12'}h normalized): $${report.freeBoard.summary.totalModeledAvoidableSpendUsd.displayUsd}`,
    '',
    '## Incidents in Common View',
  ];

  for (const item of report.freeBoard.items) {
    lines.push(
      `- [${item.scenarioId}] ${item.service} ${item.resourceId} (${item.signalSource}) | status=${item.status} | burn=$${item.costImpact.observedHourlyCostUsd.displayUsd}/hr | residual=$${item.costImpact.residualHourlyCostUsd.displayUsd}/hr | avoidable=${item.costImpact.modeledAvoidableSpendUsd ? `$${item.costImpact.modeledAvoidableSpendUsd.displayUsd}` : 'none'} | action=${item.pendingDecision.action ?? 'none'}`,
    );
  }

  lines.push('');
  lines.push('## EC2 Priced Inventory (FR-03)');
  for (const inv of report.freeBoard.ec2Inventory) {
    lines.push(
      `- ${inv.inventoryId}: ${inv.resourceId} (${inv.instanceSpecs.instanceType}, ${inv.currentState}) | running=$${inv.totalHourlyRunningUsd.displayUsd}/hr | stoppedResidual=$${inv.residualHourlyStoppedUsd.displayUsd}/hr | timing=${inv.timing.eventToArrivalSeconds}s+${inv.timing.arrivalToInventorySeconds}s | duplicatesCollapsed=${inv.duplicateEventsCollapsed} | creator=${inv.creatorAttribution.status}`,
    );
  }

  lines.push('');
  lines.push('## Funding Context');
  lines.push(
    `- Free Mode: status=${report.freeBoard.fundingForecast?.freeRunway?.runwayStatus} (effectiveEnd=${report.freeBoard.fundingForecast?.freeRunway?.effectiveRunwayEndUtc ?? 'unknown'})`,
  );
  lines.push(
    `- Paid Mode (Zero-Credit): netCash=$${report.paidBoard.fundingForecast?.paidExposure?.projectedNetCashExposureUsd.displayUsd} (headroom=$${report.paidBoard.fundingForecast?.paidExposure?.budgetHeadroomUsd?.displayUsd})`,
  );

  return lines.join('\n');
}
