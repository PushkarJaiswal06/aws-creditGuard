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

function canonicalStableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalStableJson(v)).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    return `{${keys
      .map((k) => `${JSON.stringify(k)}:${canonicalStableJson(obj[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function addEvidenceStrict(
  evidenceMap: Map<string, Evidence>,
  ev: Evidence,
  expectedAccountAlias: string,
): void {
  if (ev.accountAlias !== expectedAccountAlias) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'ScopeMismatch',
      `Evidence '${ev.evidenceId}' accountAlias '${ev.accountAlias}' does not match board accountAlias '${expectedAccountAlias}'`,
      [{ path: 'evidence', message: 'Evidence accountAlias mismatch' }],
    );
  }
  const existing = evidenceMap.get(ev.evidenceId);
  if (existing !== undefined) {
    if (canonicalStableJson(existing) !== canonicalStableJson(ev)) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'ConflictingEvidenceId',
        `Conflicting evidence definitions share evidenceId '${ev.evidenceId}'`,
        [{ path: 'evidence', message: `Conflicting evidenceId '${ev.evidenceId}'` }],
      );
    }
    return;
  }
  evidenceMap.set(ev.evidenceId, ev);
}

function incidentWindowBounds(entry: CommonIncidentEntry): {
  readonly startMs: number;
  readonly endMs: number;
} {
  const startMs = Date.parse(
    entry.timestamps.eventAtUtc ??
      entry.timestamps.receivedAtUtc ??
      entry.timestamps.lastObservedUtc,
  );
  const endMs = Math.max(startMs, Date.parse(entry.timestamps.lastObservedUtc));
  return { startMs, endMs };
}

function doIntervalsOverlap(a: CommonIncidentEntry, b: CommonIncidentEntry): boolean {
  const aWin = incidentWindowBounds(a);
  const bWin = incidentWindowBounds(b);
  if (aWin.startMs < aWin.endMs && bWin.startMs < bWin.endMs) {
    return aWin.startMs < bWin.endMs && bWin.startMs < aWin.endMs;
  }
  return aWin.startMs <= bWin.endMs && bWin.startMs <= aWin.endMs;
}

function compareAuthoritativeRevision(a: CommonIncidentEntry, b: CommonIncidentEntry): number {
  const revDiff = (a.revision ?? 0) - (b.revision ?? 0);
  if (revDiff !== 0) {
    return revDiff;
  }
  const recDiff = Date.parse(a.timestamps.recordedAtUtc) - Date.parse(b.timestamps.recordedAtUtc);
  if (recDiff !== 0) {
    return recDiff;
  }
  return Date.parse(a.timestamps.lastObservedUtc) - Date.parse(b.timestamps.lastObservedUtc);
}

function compareEventRecency(a: CommonIncidentEntry, b: CommonIncidentEntry): number {
  const lastDiff =
    Date.parse(a.timestamps.lastObservedUtc) - Date.parse(b.timestamps.lastObservedUtc);
  if (lastDiff !== 0) {
    return lastDiff;
  }
  const startDiff = incidentWindowBounds(a).startMs - incidentWindowBounds(b).startMs;
  if (startDiff !== 0) {
    return startDiff;
  }
  const aRecMs = Date.parse(a.timestamps.receivedAtUtc ?? a.timestamps.lastObservedUtc);
  const bRecMs = Date.parse(b.timestamps.receivedAtUtc ?? b.timestamps.lastObservedUtc);
  return aRecMs - bRecMs;
}

function classifyApproval(
  isSynthetic: boolean,
  action: string | null,
): 'simulated-approval' | 'live-approval' | 'simulated-non-actionable' | 'live-non-actionable' {
  if (action !== null) {
    return isSynthetic ? 'simulated-approval' : 'live-approval';
  }
  return isSynthetic ? 'simulated-non-actionable' : 'live-non-actionable';
}

function entrySortKey(item: CommonIncidentEntry): string {
  const bounds = incidentWindowBounds(item);
  return [
    item.signalSource === 'synthetic-replay' ? '1' : '0',
    item.isSynthetic ? '1' : '0',
    item.service,
    item.scenarioId,
    String(bounds.startMs).padStart(16, '0'),
    String(bounds.endMs).padStart(16, '0'),
    item.accountAlias,
    item.region,
    item.resourceId,
    item.incidentId,
  ].join('|');
}

interface CandidateRecord {
  readonly entry: CommonIncidentEntry;
  readonly ec2Assessment?: Ec2IncidentAssessment;
  readonly lambdaAssessment?: ReadOnlyIncidentAssessment;
}

function resolveSameIncidentGroup(group: readonly CandidateRecord[]): CandidateRecord {
  const uniqueRecords: CandidateRecord[] = [];
  const seenCanonicals = new Set<string>();
  for (const rec of group) {
    const canon = canonicalStableJson({
      entry: rec.entry,
      ec2Evidence: rec.ec2Assessment?.evidence ?? null,
      ec2Inventory: rec.ec2Assessment?.inventoryItem ?? null,
      lambdaEvidence: rec.lambdaAssessment?.evidence ?? null,
    });
    if (!seenCanonicals.has(canon)) {
      seenCanonicals.add(canon);
      uniqueRecords.push(rec);
    }
  }
  if (uniqueRecords.length === 1) {
    return uniqueRecords[0]!;
  }

  let best = uniqueRecords[0]!;
  let tiedTop = false;
  for (const rec of uniqueRecords.slice(1)) {
    const cmp = compareAuthoritativeRevision(rec.entry, best.entry);
    if (cmp > 0) {
      best = rec;
      tiedTop = false;
    } else if (cmp === 0) {
      tiedTop = true;
    }
  }
  if (tiedTop) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'ConflictingIncidentRevision',
      `Conflicting revisions for incident '${best.entry.incidentId}' (${best.entry.signalSource}) have tied authoritative revision/timestamps`,
      [{ path: 'items', message: 'Unresolved tied conflict between same-incident revisions' }],
    );
  }
  return best;
}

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
    dataOrigin: assessment.isSynthetic ? 'synthetic' : 'real',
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
      approvalClassification: classifyApproval(
        assessment.isSynthetic,
        assessment.proposal ? 'stop-ec2-instance' : null,
      ),
      decisionReason:
        assessment.isSynthetic && assessment.proposal !== null
          ? `[SIMULATED DRY-RUN APPROVAL] ${assessment.proposalDecisionReason}`
          : assessment.proposalDecisionReason,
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
    dataOrigin: assessment.isSynthetic ? 'synthetic' : 'real',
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
      approvalClassification: classifyApproval(
        assessment.isSynthetic,
        assessment.proposal ? 'set-lambda-concurrency-cap' : null,
      ),
      decisionReason:
        assessment.isSynthetic && assessment.proposal !== null
          ? `[SIMULATED DRY-RUN APPROVAL] ${assessment.proposalDecisionReason}`
          : assessment.proposalDecisionReason,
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
    status: inc.status === 'awaiting-approval' ? 'open' : inc.status,
    severity: inc.severity,
    isSynthetic: true,
    dataOrigin: 'synthetic',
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
      action: null,
      proposalId: null,
      proposalDigest: null,
      dryRun: true,
      mode: prop.mode,
      approvalClassification: 'simulated-non-actionable',
      decisionReason: `[SYNTHETIC BASELINE COMPARISON] Reference proposal ${prop.proposalId}; excluded from actionable decision queue.`,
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

  const rawRecords: CandidateRecord[] = [
    ...params.ec2Assessments.map((ec2) => ({
      entry: toCommonIncidentFromEc2(ec2),
      ec2Assessment: ec2,
    })),
    ...params.lambdaAssessments.map((lam) => ({
      entry: toCommonIncidentFromLambda(lam),
      lambdaAssessment: lam,
    })),
    ...(params.extraEntries ?? []).map((entry) => ({
      entry: parseCommonIncidentEntry(entry),
    })),
  ];

  const replayRecords: CandidateRecord[] = [];
  const candidateRecords: CandidateRecord[] = [];
  for (const rec of rawRecords) {
    if (rec.entry.signalSource === 'synthetic-replay') {
      replayRecords.push(rec);
    } else {
      candidateRecords.push(rec);
    }
  }

  // Reject any attempt by a synthetic row to impersonate/share incidentId or dedupeKey with a real observation.
  const originByIncidentKey = new Map<string, boolean>();
  for (const rec of candidateRecords) {
    const item = rec.entry;
    for (const idKey of [
      `id:${item.accountAlias}::${item.region}::${item.service}::${item.resourceId}::${item.incidentId}`,
      `dk:${item.accountAlias}::${item.region}::${item.service}::${item.resourceId}::${item.dedupeKey}`,
    ]) {
      const priorOrigin = originByIncidentKey.get(idKey);
      if (priorOrigin !== undefined && priorOrigin !== item.isSynthetic) {
        throw new ContractValidationError(
          'INVALID_CONTRACT',
          'MixedOriginConflict',
          `Synthetic and real observations cannot share incident/dedupe identity (${item.incidentId})`,
          [{ path: 'items', message: 'Synthetic row cannot share real incident identity' }],
        );
      }
      originByIncidentKey.set(idKey, item.isSynthetic);
    }
  }

  // Partition by (accountAlias, region, service, resourceId, signalSource, isSynthetic) so revision
  // resolution is strictly scoped to the same incident, overlaps across distinct incidents fail
  // consistently in every input permutation, and synthetic rows never overwrite real rows.
  const candidatesBySourceBucket = new Map<string, CandidateRecord[]>();
  for (const rec of candidateRecords) {
    const item = rec.entry;
    const bucketKey = `${item.accountAlias}::${item.region}::${item.service}::${item.resourceId}::${item.signalSource}::${String(item.isSynthetic)}`;
    const bucket = candidatesBySourceBucket.get(bucketKey);
    if (bucket !== undefined) {
      bucket.push(rec);
    } else {
      candidatesBySourceBucket.set(bucketKey, [rec]);
    }
  }

  const resolvedLiveRecords: CandidateRecord[] = [];
  for (const bucket of candidatesBySourceBucket.values()) {
    // 1. Same-incident equivalence classes (connected by incidentId OR dedupeKey)
    const visited = new Array<boolean>(bucket.length).fill(false);
    const mergedRecords: CandidateRecord[] = [];
    for (let i = 0; i < bucket.length; i++) {
      if (visited[i]) {
        continue;
      }
      visited[i] = true;
      const component: CandidateRecord[] = [bucket[i]!];
      const knownIds = new Set<string>([bucket[i]!.entry.incidentId]);
      const knownKeys = new Set<string>([bucket[i]!.entry.dedupeKey]);
      let changed = true;
      while (changed) {
        changed = false;
        for (let j = 0; j < bucket.length; j++) {
          if (visited[j]) {
            continue;
          }
          const other = bucket[j]!;
          if (knownIds.has(other.entry.incidentId) || knownKeys.has(other.entry.dedupeKey)) {
            visited[j] = true;
            component.push(other);
            knownIds.add(other.entry.incidentId);
            knownKeys.add(other.entry.dedupeKey);
            changed = true;
          }
        }
      }
      mergedRecords.push(resolveSameIncidentGroup(component));
    }

    // 2. Reject any overlapping windows among distinct independent incidents in the same source bucket
    for (let i = 0; i < mergedRecords.length; i++) {
      for (let j = i + 1; j < mergedRecords.length; j++) {
        if (doIntervalsOverlap(mergedRecords[i]!.entry, mergedRecords[j]!.entry)) {
          throw new ContractValidationError(
            'INVALID_CONTRACT',
            'OverlappingIncidentWindows',
            `Distinct same-source incidents '${mergedRecords[i]!.entry.incidentId}' and '${mergedRecords[j]!.entry.incidentId}' for '${mergedRecords[i]!.entry.resourceId}' have overlapping windows`,
            [{ path: 'items', message: 'Ambiguous overlapping distinct-incident windows' }],
          );
        }
      }
    }

    for (const resolved of mergedRecords) {
      resolvedLiveRecords.push(resolved);
    }
  }

  resolvedLiveRecords.sort((a, b) => entrySortKey(a.entry).localeCompare(entrySortKey(b.entry)));
  replayRecords.sort((a, b) => entrySortKey(a.entry).localeCompare(entrySortKey(b.entry)));
  const selectedRecords: CandidateRecord[] = [...resolvedLiveRecords, ...replayRecords];
  const resolvedLiveItems: CommonIncidentEntry[] = resolvedLiveRecords.map((r) => r.entry);
  const items: CommonIncidentEntry[] = selectedRecords.map((r) => r.entry);
  const selectedEc2Assessments: Ec2IncidentAssessment[] = selectedRecords.flatMap((r) =>
    r.ec2Assessment ? [r.ec2Assessment] : [],
  );
  const selectedLambdaAssessments: ReadOnlyIncidentAssessment[] = selectedRecords.flatMap((r) =>
    r.lambdaAssessment ? [r.lambdaAssessment] : [],
  );

  const fundingForecastProvenance: 'none' | 'real' | 'synthetic' =
    params.fundingForecast === null
      ? 'none'
      : params.fundingForecast.isSynthetic
        ? 'synthetic'
        : 'real';

  const isSynthetic =
    params.isSynthetic ||
    items.some((item) => item.isSynthetic) ||
    selectedEc2Assessments.some((ec2) => ec2.isSynthetic) ||
    (params.fundingForecast?.isSynthetic ?? false);

  const anyItemReal =
    items.some((item) => !item.isSynthetic) ||
    selectedEc2Assessments.some((ec2) => !ec2.inventoryItem.isSynthetic);
  const anyItemSynthetic =
    items.some((item) => item.isSynthetic) ||
    selectedEc2Assessments.some((ec2) => ec2.inventoryItem.isSynthetic);
  const reportOrigin =
    anyItemSynthetic && anyItemReal
      ? 'mixed-real-and-synthetic'
      : anyItemSynthetic ||
          (items.length === 0 &&
            selectedEc2Assessments.length === 0 &&
            (params.fundingForecast === null ? isSynthetic : params.fundingForecast.isSynthetic))
        ? 'synthetic-fixture'
        : 'real-observations';

  // Project evidence strictly for the selected/winning incident revisions so superseded
  // revisions do not inject old decision-time evidence, while conflicting definitions among
  // selected records still fail loudly.
  const evidenceMap = new Map<string, Evidence>();
  for (const ec2 of selectedEc2Assessments) {
    for (const ev of ec2.evidence) {
      addEvidenceStrict(evidenceMap, ev, params.accountAlias);
    }
  }
  for (const lam of selectedLambdaAssessments) {
    for (const ev of lam.evidence) {
      addEvidenceStrict(evidenceMap, ev, params.accountAlias);
    }
  }
  const selectedEvidenceIds = new Set(items.flatMap((item) => item.evidenceIds));
  for (const ev of params.extraEvidence ?? []) {
    if (items.length === 0 || selectedEvidenceIds.has(ev.evidenceId)) {
      addEvidenceStrict(evidenceMap, ev, params.accountAlias);
    }
  }

  const summaryByResource = new Map<
    string,
    {
      readonly entry: CommonIncidentEntry;
      readonly burnExact: string;
      readonly avoidableExact: string | null;
      readonly horizonHours: string;
    }
  >();
  let awaitingApprovalCount = 0;
  let simulatedApprovalCount = 0;
  let protectedPreservedCount = 0;
  let insufficientEvidenceCount = 0;
  let realIncidentCount = 0;
  let syntheticIncidentCount = 0;

  for (const item of resolvedLiveItems) {
    if (item.isSynthetic) {
      syntheticIncidentCount += 1;
    } else {
      realIncidentCount += 1;
    }
    if (item.status === 'awaiting-approval') {
      awaitingApprovalCount += 1;
      if (item.isSynthetic) {
        simulatedApprovalCount += 1;
      }
    } else if (item.status === 'protected-preserved') {
      protectedPreservedCount += 1;
    } else if (item.status === 'insufficient-evidence') {
      insufficientEvidenceCount += 1;
    }
  }

  // On mixed boards (real observations + synthetic rows), keep synthetic rows visible in items
  // but exclude them from real burn and avoidable-spend totals; keep synthetic-only demo intact.
  const totalContributingItems =
    realIncidentCount > 0 ? resolvedLiveItems.filter((item) => !item.isSynthetic) : resolvedLiveItems;

  for (const item of totalContributingItems) {
    const scopeKey = `${item.accountAlias}::${item.region}::${item.service}::${item.resourceId}`;
    const existing = summaryByResource.get(scopeKey);
    if (existing === undefined) {
      summaryByResource.set(scopeKey, {
        entry: item,
        burnExact: item.costImpact.observedHourlyCostUsd.exactUsd,
        avoidableExact: item.costImpact.modeledAvoidableSpendUsd?.exactUsd ?? null,
        horizonHours: item.costImpact.horizonHours,
      });
    } else {
      const recencyCmp = compareEventRecency(item, existing.entry);
      if (recencyCmp > 0) {
        summaryByResource.set(scopeKey, {
          entry: item,
          burnExact: item.costImpact.observedHourlyCostUsd.exactUsd,
          avoidableExact: item.costImpact.modeledAvoidableSpendUsd?.exactUsd ?? null,
          horizonHours: item.costImpact.horizonHours,
        });
      } else if (
        recencyCmp === 0 &&
        (item.costImpact.observedHourlyCostUsd.exactUsd !== existing.burnExact ||
          (item.costImpact.modeledAvoidableSpendUsd?.exactUsd ?? null) !== existing.avoidableExact ||
          item.costImpact.horizonHours !== existing.horizonHours)
      ) {
        throw new ContractValidationError(
          'INVALID_CONTRACT',
          'ConflictingIncidentRecency',
          `Independent incidents '${existing.entry.incidentId}' and '${item.incidentId}' on '${item.resourceId}' share identical event recency with conflicting cost impacts`,
          [{ path: 'items', message: 'Unresolved tied event-recency conflict for current resource burn' }],
        );
      }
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
    reportOrigin,
    fundingForecastProvenance,
    items,
    ec2Inventory: selectedEc2Assessments.map((a) => a.inventoryItem),
    evidence: [...evidenceMap.values()],
    fundingForecast: params.fundingForecast,
    summary: {
      totalIncidents: resolvedLiveItems.length,
      realIncidentCount,
      syntheticIncidentCount,
      awaitingApprovalCount,
      simulatedApprovalCount,
      protectedPreservedCount,
      insufficientEvidenceCount,
      replayComparisonCount: replayRecords.length,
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
    maxObservationAgeSeconds: 86_400,
    isSynthetic: true,
  });

  const ec2RehearsalAssessment = evaluateEc2CreationIncident({
    observations: ec2RehearsalCollected.observations,
    priorDuplicatesCollapsed: ec2RehearsalCollected.duplicateEventsCollapsed,
    additionalEvidence: ec2RehearsalCollected.evidence,
    inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
    referenceUtc: refUtc,
    horizonHours: 18,
    activitySnapshot: {
      schemaVersion: SCHEMA_VERSION_V1,
      accountAlias: WINTER_FEST_ACCOUNT,
      region: WINTER_FEST_REGION,
      resourceId: REHEARSAL_EC2_RESOURCE_ID,
      observedAtUtc: '2026-12-18T22:15:30Z',
      window: { startUtc: '2026-12-18T22:00:00Z', endUtc: '2026-12-18T22:15:00Z' },
      maxAgeSeconds: 900,
      averageCpuPercent: 0.4,
      networkBytesPerHour: 1024,
      sampleCount: 3,
      source: 'cloudwatch-ec2-metrics',
    },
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
    maxObservationAgeSeconds: 86_400,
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
  const board = report.freeBoard;
  const nonReplayItems = board.items.filter((i) => i.signalSource !== 'synthetic-replay');
  const replayItems = board.items.filter((i) => i.signalSource === 'synthetic-replay');
  const originBanner =
    board.reportOrigin === 'synthetic-fixture'
      ? 'SYNTHETIC FIXTURE SIMULATION (isSynthetic=true, no real AWS actions)'
      : board.reportOrigin === 'mixed-real-and-synthetic'
        ? 'MIXED BOARD (REAL + SYNTHETIC OBSERVATIONS, synthetic cannot replace real)'
        : 'REAL ACCOUNT OBSERVATIONS (isSynthetic=false)';
  const sectionHeading =
    board.reportOrigin === 'synthetic-fixture'
      ? '## Synthetic Fixture Incidents (Simulated)'
      : board.reportOrigin === 'mixed-real-and-synthetic'
        ? '## Common View Incidents (Real + Synthetic Separated)'
        : '## Real Account Incidents in Common View';

  const totalBurnLabel =
    board.reportOrigin === 'mixed-real-and-synthetic'
      ? `Real-Only Observed Hourly Burn: $${board.summary.totalObservedHourlyBurnUsd.displayUsd}/hr | Real-Only Modeled Avoidable (${board.summary.avoidableSpendHorizonHours ?? '12'}h normalized): $${board.summary.totalModeledAvoidableSpendUsd.displayUsd} (synthetic rows excluded from real totals)`
      : `Unique-Resource Observed Hourly Burn: $${board.summary.totalObservedHourlyBurnUsd.displayUsd}/hr | Unique-Resource Modeled Avoidable (${board.summary.avoidableSpendHorizonHours ?? '12'}h normalized): $${board.summary.totalModeledAvoidableSpendUsd.displayUsd}`;

  const lines: string[] = [
    `# Credit Guard · Common Incident View (${board.reportOrigin})`,
    `Account: ${board.accountAlias} | Origin: ${originBanner} | Forecast Provenance: ${board.fundingForecastProvenance} | Generated: ${board.generatedAtUtc} | Incidents: ${board.summary.totalIncidents} (real=${board.summary.realIncidentCount}, synthetic=${board.summary.syntheticIncidentCount}) | Approvals Pending: ${board.summary.awaitingApprovalCount} (simulated=${board.summary.simulatedApprovalCount}) | Replay Comparisons: ${board.summary.replayComparisonCount ?? replayItems.length}`,
    `- ${totalBurnLabel}`,
    '',
    sectionHeading,
  ];

  for (const item of nonReplayItems) {
    const originBadge = item.isSynthetic ? '[SYNTHETIC]' : '[REAL]';
    const decisionTag =
      item.pendingDecision.action !== null
        ? item.isSynthetic
          ? `simulated-approval:${item.pendingDecision.action}`
          : `approval-required:${item.pendingDecision.action}`
        : item.pendingDecision.approvalClassification;
    lines.push(
      `- ${originBadge} [${item.scenarioId}] ${item.service} ${item.resourceId} (${item.signalSource}) | status=${item.status} | origin=${item.dataOrigin} | burn=$${item.costImpact.observedHourlyCostUsd.displayUsd}/hr | residual=$${item.costImpact.residualHourlyCostUsd.displayUsd}/hr | avoidable=${item.costImpact.modeledAvoidableSpendUsd ? `$${item.costImpact.modeledAvoidableSpendUsd.displayUsd}` : 'none'} | decision=${decisionTag} (dryRun=${item.pendingDecision.dryRun})`,
    );
  }

  if (replayItems.length > 0) {
    lines.push('');
    lines.push('## Seeded Replay Comparison (Non-Actionable Baseline)');
    for (const item of replayItems) {
      lines.push(
        `- [SYNTHETIC] [${item.scenarioId}] ${item.service} ${item.resourceId} (${item.signalSource}) | status=${item.status} | origin=${item.dataOrigin} | burn=$${item.costImpact.observedHourlyCostUsd.displayUsd}/hr | decision=${item.pendingDecision.approvalClassification} | note=${item.pendingDecision.decisionReason}`,
      );
    }
  }

  lines.push('');
  lines.push('## EC2 Priced Inventory (FR-03)');
  for (const inv of board.ec2Inventory) {
    const originBadge = inv.isSynthetic ? '[SYNTHETIC]' : '[REAL]';
    lines.push(
      `- ${originBadge} ${inv.inventoryId}: ${inv.resourceId} (${inv.instanceSpecs.instanceType}, ${inv.currentState}) | running=$${inv.totalHourlyRunningUsd.displayUsd}/hr | stoppedResidual=$${inv.residualHourlyStoppedUsd.displayUsd}/hr | timing=${inv.timing.eventToArrivalSeconds}s+${inv.timing.arrivalToInventorySeconds}s | duplicatesCollapsed=${inv.duplicateEventsCollapsed} | creator=${inv.creatorAttribution.status}`,
    );
  }

  lines.push('');
  lines.push(
    `## Funding Context (Free Provenance: ${board.fundingForecastProvenance} | Paid Provenance: ${report.paidBoard.fundingForecastProvenance})`,
  );
  const freeLabel =
    board.fundingForecastProvenance === 'synthetic'
      ? '[SYNTHETIC SIMULATION FORECAST] '
      : board.fundingForecastProvenance === 'real'
        ? '[REAL FORECAST] '
        : '[NO FORECAST ATTACHED] ';
  const paidLabel =
    report.paidBoard.fundingForecastProvenance === 'synthetic'
      ? '[SYNTHETIC SIMULATION FORECAST] '
      : report.paidBoard.fundingForecastProvenance === 'real'
        ? '[REAL FORECAST] '
        : '[NO FORECAST ATTACHED] ';
  lines.push(
    `- ${freeLabel}Free Mode: status=${board.fundingForecast?.freeRunway?.runwayStatus ?? 'none'} (effectiveEnd=${board.fundingForecast?.freeRunway?.effectiveRunwayEndUtc ?? 'unknown'})`,
  );
  lines.push(
    `- ${paidLabel}Paid Mode (Zero-Credit): netCash=$${report.paidBoard.fundingForecast?.paidExposure?.projectedNetCashExposureUsd.displayUsd ?? 'none'} (headroom=$${report.paidBoard.fundingForecast?.paidExposure?.budgetHeadroomUsd?.displayUsd ?? 'none'})`,
  );

  return lines.join('\n');
}
