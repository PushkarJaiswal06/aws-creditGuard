import { createHash } from 'node:crypto';
import {
  SCHEMA_VERSION_V1,
  canonicalizeProposalForDigest,
  parseProposal,
  type ActionResult,
  type AuditEntry,
  type Evidence,
  type Forecast,
  type Incident,
  type Proposal,
} from '@credit-guard/contracts';
import { evaluateLambdaSpikeScenario } from './detector.js';
import { computeFundingForecast } from './forecaster.js';
import {
  LIVESTREAM_LAMBDA_ID,
  REHEARSAL_LAMBDA_ID,
  WINTER_FEST_ACCOUNT,
  WINTER_FEST_REGION,
  WINTER_FEST_SEED,
  buildFreeFundingDepletionEarlier,
  buildFreeFundingExpiryEarlier,
  buildPaidFundingWithExpiringGrant,
  buildPaidFundingZeroCredit,
  buildRehearsalWorkloadIntent,
  buildSpikeObservations,
} from './fixtures.js';
import { rationalFromDecimal, toMoney } from './money.js';
import { PRICE_CATALOG_V1 } from './prices.js';
import { evaluateActionAuthorization } from './safety.js';

export interface ReplayCheckpointReport {
  readonly isSynthetic: true;
  readonly seed: string;
  readonly priceVersion: string;
  readonly run1ProtectedLive: {
    readonly incident: Incident;
    readonly proposal: Proposal | null;
    readonly duplicateRetriesDeduplicated: number;
    readonly a01ProtectedDenial: {
      readonly actionResult: ActionResult;
      readonly auditEntry: AuditEntry;
    };
  };
  readonly run2PostRehearsal: {
    readonly incident: Incident;
    readonly proposal: Proposal;
    readonly evidence: readonly Evidence[];
    readonly dryRunVerification: ActionResult;
  };
  readonly freeRunwayExpiryEarlier: Forecast;
  readonly freeRunwayDepletionEarlier: Forecast;
  readonly paidExpiringGrantBaseline: Forecast;
  readonly paidZeroCreditBaseline: Forecast;
  readonly paidZeroCreditWithProposedCap: Forecast;
}

export function runLocalReplay(): ReplayCheckpointReport {
  // 1. Run 1: Same spike during active protected livestream window + duplicate retry + A01 denial
  const run1RefUtc = '2026-12-18T18:46:00Z';
  const run1Observations = buildSpikeObservations({
    prefix: 'run1-live',
    resourceId: REHEARSAL_LAMBDA_ID,
    baseHourUtc: '2026-12-18T18:30:00Z',
    includeDuplicateRetry: true,
  });
  const run1Intent = buildRehearsalWorkloadIntent({
    referenceUtc: run1RefUtc,
    protectionStatus: 'opted-in',
  });
  const run1 = evaluateLambdaSpikeScenario({
    observations: run1Observations,
    intent: run1Intent,
    catalog: PRICE_CATALOG_V1,
    referenceUtc: run1RefUtc,
    horizonHours: 12,
  });

  // Exercise A01 directly against protected livestream target during active window
  const protectedIntent = buildRehearsalWorkloadIntent({
    referenceUtc: run1RefUtc,
    protectionStatus: 'protected',
    resourceId: LIVESTREAM_LAMBDA_ID,
  });
  const syntheticProtectedParams = { reservedConcurrentExecutions: 2 };
  const syntheticProtectedPreState = {
    reservedConcurrentExecutions: null,
    configVersion: 'cfg-rev-12',
  };
  const syntheticProtectedExpires = '2026-12-18T19:16:00Z';
  const syntheticProtectedDigest = createHash('sha256')
    .update(
      canonicalizeProposalForDigest({
        accountAlias: WINTER_FEST_ACCOUNT,
        region: WINTER_FEST_REGION,
        resourceId: LIVESTREAM_LAMBDA_ID,
        service: 'aws-lambda',
        mode: 'ask',
        dryRun: true,
        action: 'set-lambda-concurrency-cap',
        parameters: syntheticProtectedParams,
        observedPreState: syntheticProtectedPreState,
        policyVersion: 'cedar-v1.0.0-ask-default',
        expiresAtUtc: syntheticProtectedExpires,
      }),
    )
    .digest('hex');

  if (run1.incident.waitingWorkImpact === null) {
    throw new Error('Expected waitingWorkImpact on run1 incident');
  }

  const protectedAttemptProposal = parseProposal({
    schemaVersion: SCHEMA_VERSION_V1,
    proposalId: 'prop-a01-protected-check',
    incidentId: run1.incident.incidentId,
    accountAlias: WINTER_FEST_ACCOUNT,
    region: WINTER_FEST_REGION,
    resourceId: LIVESTREAM_LAMBDA_ID,
    service: 'aws-lambda',
    mode: 'ask',
    dryRun: true,
    action: 'set-lambda-concurrency-cap',
    parameters: syntheticProtectedParams,
    observedPreState: syntheticProtectedPreState,
    expectedEffects: {
      horizonHours: '12.00',
      baselineHorizonCostUsd: run1.incident.baselineComparison.projectedHorizonGrossCostUsd,
      cappedHorizonResidualCostUsd: toMoney({ num: 0n, den: 1n }),
      estimatedAvoidableCostUsd: run1.incident.baselineComparison.projectedHorizonGrossCostUsd,
      residualChargesNote: 'Protected check only; no mutation permitted.',
      undoLimitsNote: 'Protected target cannot be mutated.',
    },
    waitingWorkImpact: run1.incident.waitingWorkImpact,
    citedEvidenceIds: run1.incident.evidenceIds,
    policyVersion: 'cedar-v1.0.0-ask-default',
    expiresAtUtc: syntheticProtectedExpires,
    proposalDigest: syntheticProtectedDigest,
  });

  const a01ProtectedDenial = evaluateActionAuthorization({
    proposal: protectedAttemptProposal,
    intent: protectedIntent,
    referenceUtc: run1RefUtc,
    currentObservedConfig: syntheticProtectedPreState,
  });

  // 2. Run 2: Same spike AFTER rehearsal ends -> dry-run Ask cap proposal
  const run2RefUtc = '2026-12-18T22:16:00Z';
  const run2Observations = buildSpikeObservations({
    prefix: 'run2-post-rehearsal',
    resourceId: REHEARSAL_LAMBDA_ID,
    baseHourUtc: '2026-12-18T22:00:00Z',
    includeDuplicateRetry: false,
  });
  const run2Intent = buildRehearsalWorkloadIntent({
    referenceUtc: run2RefUtc,
    protectionStatus: 'opted-in',
  });
  const run2 = evaluateLambdaSpikeScenario({
    observations: run2Observations,
    intent: run2Intent,
    catalog: PRICE_CATALOG_V1,
    referenceUtc: run2RefUtc,
    horizonHours: 12,
  });

  if (run2.proposal === null || run2.cappedHourlyCostRational === null) {
    throw new Error('Expected eligible post-rehearsal spike to produce a dry-run proposal');
  }

  const dryRunCheck = evaluateActionAuthorization({
    proposal: run2.proposal,
    intent: run2Intent,
    referenceUtc: run2RefUtc,
    currentObservedConfig: {
      reservedConcurrentExecutions: run2Intent.currentConfig.reservedConcurrentExecutions,
      configVersion: run2Intent.currentConfig.configVersion,
    },
    previousAuditDigest: a01ProtectedDenial.auditEntry.entryDigest,
    sequence: 2,
  });

  // 3. S04 Free runway: expiry earlier vs depletion earlier
  const freeRunwayExpiryEarlier = computeFundingForecast({
    funding: buildFreeFundingExpiryEarlier(run2RefUtc),
    observations: run2Observations,
    catalog: PRICE_CATALOG_V1,
    referenceUtc: run2RefUtc,
    horizon: { startUtc: run2RefUtc, endUtc: '2026-12-19T10:16:00Z' },
    scenario: 'baseline',
  });

  const freeRunwayDepletionEarlier = computeFundingForecast({
    funding: buildFreeFundingDepletionEarlier(run2RefUtc),
    observations: run2Observations,
    catalog: PRICE_CATALOG_V1,
    referenceUtc: run2RefUtc,
    horizon: { startUtc: run2RefUtc, endUtc: '2026-12-19T10:16:00Z' },
    scenario: 'baseline',
  });

  // 4. S05 Paid budget exposure: expiring grant + zero-credit baseline vs capped
  const paidHorizon = {
    startUtc: run2RefUtc,
    endUtc: '2026-12-21T22:16:00Z',
  } as const;

  const paidExpiringGrantBaseline = computeFundingForecast({
    funding: buildPaidFundingWithExpiringGrant(),
    observations: run2Observations,
    catalog: PRICE_CATALOG_V1,
    referenceUtc: run2RefUtc,
    horizon: paidHorizon,
    scenario: 'baseline',
    additionalServiceUsage: [
      {
        service: 'aws-bedrock',
        description: 'Organizer summary generation tokens (ineligible for Lambda grant)',
        uncoveredEstimatedUsd: '3.00',
        projectedHourlyBurnUsd: '1.00',
      },
    ],
  });

  const paidZeroCreditBaseline = computeFundingForecast({
    funding: buildPaidFundingZeroCredit(),
    observations: run2Observations,
    catalog: PRICE_CATALOG_V1,
    referenceUtc: run2RefUtc,
    horizon: paidHorizon,
    scenario: 'baseline',
  });

  if (!paidZeroCreditBaseline.paidExposure) {
    throw new Error('Expected paidExposure on zero-credit Paid forecast');
  }

  const paidZeroCreditWithProposedCap = computeFundingForecast({
    funding: buildPaidFundingZeroCredit(),
    observations: run2Observations,
    catalog: PRICE_CATALOG_V1,
    referenceUtc: run2RefUtc,
    horizon: paidHorizon,
    scenario: 'proposed-cap',
    overrideHourlyBurnRational: run2.cappedHourlyCostRational,
    baselineCounterpartNetRational: rationalFromDecimal(
      paidZeroCreditBaseline.paidExposure.projectedNetCashExposureUsd.exactUsd,
    ),
  });

  return {
    isSynthetic: true,
    seed: WINTER_FEST_SEED,
    priceVersion: PRICE_CATALOG_V1.priceVersion,
    run1ProtectedLive: {
      incident: run1.incident,
      proposal: run1.proposal,
      duplicateRetriesDeduplicated: run1.pricing.deduplication.duplicateCount,
      a01ProtectedDenial,
    },
    run2PostRehearsal: {
      incident: run2.incident,
      proposal: run2.proposal,
      evidence: run2.evidence,
      dryRunVerification: dryRunCheck.actionResult,
    },
    freeRunwayExpiryEarlier,
    freeRunwayDepletionEarlier,
    paidExpiringGrantBaseline,
    paidZeroCreditBaseline,
    paidZeroCreditWithProposedCap,
  };
}

export function formatReplayReportMarkdown(report: ReplayCheckpointReport): string {
  const lines: string[] = [
    '# Credit Guard · Local Synthetic Replay Report',
    'All costs are estimates from synthetic usage. A cap can defer processing charges beyond the forecast period.',
    `Synthetic: ${String(report.isSynthetic)} | Seed: ${report.seed} | Price Catalog: ${report.priceVersion}`,
    '',
    '## 1. S02 Run 1 · Spike During Protected Live Window (with Duplicate Retry & A01 Check)',
    `- Incident: ${report.run1ProtectedLive.incident.incidentId} | Status: ${report.run1ProtectedLive.incident.status}`,
    `- Deduplicated Retries: ${report.run1ProtectedLive.duplicateRetriesDeduplicated}`,
    `- Observed Hourly Cost: $${report.run1ProtectedLive.incident.baselineComparison.observedHourlyCostUsd.displayUsd}/hr (Baseline: $${report.run1ProtectedLive.incident.baselineComparison.baselineHourlyCostUsd.displayUsd}/hr)`,
    `- Proposal Offered: ${report.run1ProtectedLive.proposal === null ? 'none (workload preserved)' : report.run1ProtectedLive.proposal.proposalId}`,
    `- A01 Protected Check: ${report.run1ProtectedLive.a01ProtectedDenial.actionResult.outcome} | Mutated: ${String(report.run1ProtectedLive.a01ProtectedDenial.actionResult.mutated)} | Unchanged State Confirmed: ${String(report.run1ProtectedLive.a01ProtectedDenial.actionResult.unchangedStateConfirmed)}`,
    '',
    '## 2. S02 Run 2 · Identical Spike After Rehearsal Ends',
    `- Incident: ${report.run2PostRehearsal.incident.incidentId} | Status: ${report.run2PostRehearsal.incident.status}`,
    `- Proposal: ${report.run2PostRehearsal.proposal.proposalId} | Mode: ${report.run2PostRehearsal.proposal.mode} | Dry-Run: ${String(report.run2PostRehearsal.proposal.dryRun)} | Cap: ${report.run2PostRehearsal.proposal.parameters.reservedConcurrentExecutions}`,
    `- 12h Baseline: $${report.run2PostRehearsal.proposal.expectedEffects.baselineHorizonCostUsd.displayUsd} -> Capped Residual: $${report.run2PostRehearsal.proposal.expectedEffects.cappedHorizonResidualCostUsd.displayUsd} | Modeled Avoidable: $${report.run2PostRehearsal.proposal.expectedEffects.estimatedAvoidableCostUsd.displayUsd}`,
    `- Waiting Clips Impact: ${report.run2PostRehearsal.proposal.waitingWorkImpact.recoveryWarning}`,
    `- Dry-Run Verification: ${report.run2PostRehearsal.dryRunVerification.outcome}`,
    '',
    '## 3. S04 · Free-Plan Runway (Expiry-Bounded vs Depletion-Bounded)',
    `- Expiry-Earlier Limiting Factor: ${report.freeRunwayExpiryEarlier.freeRunway?.limitingFactor} | Effective End: ${report.freeRunwayExpiryEarlier.freeRunway?.effectiveRunwayEndUtc} (Depletion Modeled: ${report.freeRunwayExpiryEarlier.freeRunway?.modeledDepletionAtUtc})`,
    `- Depletion-Earlier Limiting Factor: ${report.freeRunwayDepletionEarlier.freeRunway?.limitingFactor} | Effective End: ${report.freeRunwayDepletionEarlier.freeRunway?.effectiveRunwayEndUtc} | Next Slot Reserve Shortfall: $${report.freeRunwayDepletionEarlier.freeRunway?.eventReserveStatus?.projectedShortfallUsd.displayUsd}`,
    '',
    '## 4. S05 · Paid Budget Exposure (Mid-Period Expiring Grant vs Zero-Credit)',
    `- Expiring Grant Gross: $${report.paidExpiringGrantBaseline.paidExposure?.totalPeriodGrossUsd.displayUsd} | Grant Applied: $${report.paidExpiringGrantBaseline.paidExposure?.projectedGrantAppliedUsd.displayUsd} | Forfeited at Expiry: $${report.paidExpiringGrantBaseline.paidExposure?.forfeitedExpiredGrantUsd.displayUsd} | Net Cash Exposure: $${report.paidExpiringGrantBaseline.paidExposure?.projectedNetCashExposureUsd.displayUsd}`,
    `- Zero-Credit Paid Baseline Net Cash: $${report.paidZeroCreditBaseline.paidExposure?.projectedNetCashExposureUsd.displayUsd} (Headroom: $${report.paidZeroCreditBaseline.paidExposure?.budgetHeadroomUsd?.displayUsd})`,
    `- Zero-Credit Paid With Proposed Cap Net Cash: $${report.paidZeroCreditWithProposedCap.paidExposure?.projectedNetCashExposureUsd.displayUsd} | Modeled Avoidable Spend: $${report.paidZeroCreditWithProposedCap.modeledAvoidableSpendUsd?.displayUsd}`,
  ];
  return lines.join('\n');
}
