import { z } from 'zod';
import {
  AccountAliasSchema,
  AccountModeSchema,
  AwsRegionSchema,
  CoverageStatusSchema,
  DecimalStringSchema,
  FreshnessSchema,
  MoneySchema,
  NonEmptyIdSchema,
  SchemaVersionV1Schema,
  ServiceIdSchema,
  UtcIntervalSchema,
  UtcTimestampSchema,
  canonicalJson,
  parseWithBoundary,
} from './common.js';
import {
  LambdaMeterSchema,
  LambdaTriggerTypeSchema,
  MeterCoverageStatusSchema,
  MeterCoverageSummarySchema,
} from './observation.js';

export const CatalogActionSchema = z.literal('set-lambda-concurrency-cap');
export type CatalogAction = z.infer<typeof CatalogActionSchema>;

export const ProtectionStatusSchema = z.enum([
  'protected',
  'opted-in',
  'unmanaged',
  'guard-infrastructure',
]);
export type ProtectionStatus = z.infer<typeof ProtectionStatusSchema>;

export const EvidenceSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    evidenceId: NonEmptyIdSchema,
    accountAlias: AccountAliasSchema,
    region: AwsRegionSchema,
    resourceId: NonEmptyIdSchema,
    kind: z.enum([
      'lambda-usage',
      'lambda-config',
      'queue-health',
      'workload-intent',
      'pricing-catalog',
      'collector-sweep',
      'ec2-lifecycle',
      'ec2-inventory',
      'ec2-activity',
    ]),
    sourceObservationIds: z.array(NonEmptyIdSchema),
    summary: z.string().min(1),
    measuredValue: z.string().min(1),
    unit: z.string().min(1),
    window: UtcIntervalSchema.nullable(),
    freshness: FreshnessSchema,
    redactionLevel: z.enum(['sanitized', 'redacted-alias']),
  })
  .strict();

export type Evidence = z.infer<typeof EvidenceSchema>;

export const QueueSnapshotSchema = z
  .object({
    queueName: NonEmptyIdSchema,
    queuedItems: z.number().int().nonnegative(),
    oldestItemAgeSeconds: z.number().int().nonnegative(),
    arrivalRatePerMinute: z.number().finite().nonnegative(),
    observedAtUtc: UtcTimestampSchema,
    maxAgeSeconds: z.number().int().positive(),
  })
  .strict();

export type QueueSnapshot = z.infer<typeof QueueSnapshotSchema>;

export const WorkloadIntentSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    intentRevision: z.number().int().positive(),
    accountAlias: AccountAliasSchema,
    region: AwsRegionSchema,
    resourceId: NonEmptyIdSchema,
    service: z.literal('aws-lambda'),
    protectionStatus: ProtectionStatusSchema,
    protectedWindows: z.array(UtcIntervalSchema),
    plannedWorkWindows: z.array(UtcIntervalSchema),
    optedInActions: z.array(CatalogActionSchema),
    triggerType: LambdaTriggerTypeSchema,
    currentConfig: z
      .object({
        reservedConcurrentExecutions: z.number().int().nonnegative().nullable(),
        configVersion: NonEmptyIdSchema,
        observedAtUtc: UtcTimestampSchema,
        lastModifiedUtc: UtcTimestampSchema.nullable().optional(),
        maxAgeSeconds: z.number().int().positive(),
      })
      .strict(),
    baseline: z
      .object({
        expectedRequestsPerHour: z.number().finite().nonnegative(),
        expectedGbSecondsPerHour: z.number().finite().nonnegative(),
        expectedHourlyCostUsd: DecimalStringSchema,
      })
      .strict(),
    impactThreshold: z
      .object({
        minSpikeMultiplier: z.number().finite().positive(),
        minHourlyIncreaseUsd: DecimalStringSchema,
        minHorizonImpactUsd: DecimalStringSchema,
      })
      .strict(),
    proposedCapConcurrency: z.number().int().nonnegative(),
    queueSnapshot: QueueSnapshotSchema.nullable(),
    updatedBy: NonEmptyIdSchema,
    updatedAtUtc: UtcTimestampSchema,
  })
  .strict();

export type WorkloadIntent = z.infer<typeof WorkloadIntentSchema>;

export const WaitingWorkImpactSchema = z
  .object({
    triggerType: LambdaTriggerTypeSchema,
    queueName: NonEmptyIdSchema.nullable(),
    queuedItems: z.number().int().nonnegative().nullable(),
    oldestItemAgeSeconds: z.number().int().nonnegative().nullable(),
    arrivalRatePerMinute: z.number().finite().nonnegative().nullable(),
    cappedThroughputPerMinute: z.number().finite().nonnegative().nullable(),
    backlogTrend: z.enum(['draining', 'growing', 'halted', 'not-applicable']),
    estimatedDrainMinutesForCurrentBacklog: z.number().finite().nonnegative().nullable(),
    throttlingRisk: z.enum(['none', 'moderate', 'high', 'complete-throttle']),
    recoveryWarning: z.string().min(1),
  })
  .strict();

export type WaitingWorkImpact = z.infer<typeof WaitingWorkImpactSchema>;

export const BaselineComparisonSchema = z
  .object({
    observedDurationHours: DecimalStringSchema,
    observedRequestsPerHour: z.number().finite().nonnegative(),
    baselineRequestsPerHour: z.number().finite().nonnegative(),
    requestMultiplier: DecimalStringSchema,
    observedHourlyCostUsd: MoneySchema,
    baselineHourlyCostUsd: MoneySchema,
    hourlyIncreaseUsd: MoneySchema,
    projectedHorizonGrossCostUsd: MoneySchema,
    exceedsSpikeThreshold: z.boolean(),
  })
  .strict();

export type BaselineComparison = z.infer<typeof BaselineComparisonSchema>;

export const IncidentStatusSchema = z.enum([
  'open',
  'protected-preserved',
  'suppressed-planned',
  'below-threshold',
  'insufficient-evidence',
  'awaiting-approval',
]);

export type IncidentStatus = z.infer<typeof IncidentStatusSchema>;

export const IncidentSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    incidentId: NonEmptyIdSchema,
    dedupeKey: NonEmptyIdSchema,
    mergeWindowMinutes: z.literal(30),
    accountAlias: AccountAliasSchema,
    region: AwsRegionSchema,
    resourceId: NonEmptyIdSchema,
    service: z.literal('aws-lambda'),
    class: z.literal('lambda-usage-spike'),
    status: IncidentStatusSchema,
    severity: z.enum(['info', 'low', 'medium', 'high', 'critical']),
    firstObservedUtc: UtcTimestampSchema,
    lastObservedUtc: UtcTimestampSchema,
    detectorVersion: NonEmptyIdSchema,
    priceVersion: NonEmptyIdSchema,
    baselineComparison: BaselineComparisonSchema,
    evidenceIds: z.array(NonEmptyIdSchema).min(1),
    waitingWorkImpact: WaitingWorkImpactSchema.nullable(),
    meterCoverage: MeterCoverageSummarySchema.optional(),
    blockedReasons: z.array(z.string()),
    explanation: z.string().min(1),
    isSynthetic: z.boolean(),
  })
  .strict();

export type Incident = z.infer<typeof IncidentSchema>;

export const ProposalSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    proposalId: NonEmptyIdSchema,
    incidentId: NonEmptyIdSchema,
    accountAlias: AccountAliasSchema,
    region: AwsRegionSchema,
    resourceId: NonEmptyIdSchema,
    service: z.literal('aws-lambda'),
    mode: z.literal('ask'),
    dryRun: z.boolean(),
    action: CatalogActionSchema,
    parameters: z
      .object({
        reservedConcurrentExecutions: z.number().int().nonnegative(),
      })
      .strict(),
    observedPreState: z
      .object({
        reservedConcurrentExecutions: z.number().int().nonnegative().nullable(),
        configVersion: NonEmptyIdSchema,
      })
      .strict(),
    expectedEffects: z
      .object({
        horizonHours: DecimalStringSchema,
        baselineHorizonCostUsd: MoneySchema,
        cappedHorizonResidualCostUsd: MoneySchema,
        estimatedAvoidableCostUsd: MoneySchema,
        residualChargesNote: z.string().min(1),
        undoLimitsNote: z.string().min(1),
      })
      .strict(),
    waitingWorkImpact: WaitingWorkImpactSchema,
    citedEvidenceIds: z.array(NonEmptyIdSchema).min(1),
    policyVersion: NonEmptyIdSchema,
    expiresAtUtc: UtcTimestampSchema,
    proposalDigest: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

export type Proposal = z.infer<typeof ProposalSchema>;

export const FreeRunwayForecastSchema = z
  .object({
    availableCreditsUsd: MoneySchema,
    creditsObservedAtUtc: UtcTimestampSchema,
    planExpiresAtUtc: UtcTimestampSchema,
    modeledDepletionAtUtc: UtcTimestampSchema.nullable(),
    effectiveRunwayEndUtc: UtcTimestampSchema.nullable(),
    limitingFactor: z.enum([
      'credit-depletion',
      'plan-expiry',
      'tie',
      'credits-exhausted',
      'incomplete-coverage',
    ]),
    runwayStatus: z.enum([
      'active-depletion-earlier',
      'active-expiry-earlier',
      'bounded-by-expiry-zero-burn',
      'exhausted',
      'incomplete-coverage',
    ]),
    eventReserveStatus: z
      .object({
        slotName: NonEmptyIdSchema,
        slotInterval: UtcIntervalSchema,
        reservedUsd: MoneySchema,
        projectedRemainingAtSlotStartUsd: MoneySchema,
        projectedShortfallUsd: MoneySchema,
        canCoverReserve: z.boolean(),
      })
      .strict()
      .nullable(),
  })
  .strict();

export type FreeRunwayForecast = z.infer<typeof FreeRunwayForecastSchema>;

export const CreditLotProjectionSchema = z
  .object({
    lotId: NonEmptyIdSchema,
    expiresAtUtc: UtcTimestampSchema,
    eligibleServices: z.array(ServiceIdSchema).min(1),
    initialRemainingUsd: MoneySchema,
    appliedUsd: MoneySchema,
    forfeitedAtExpiryUsd: MoneySchema,
    remainingAfterPeriodUsd: MoneySchema,
  })
  .strict();

export type CreditLotProjection = z.infer<typeof CreditLotProjectionSchema>;

export const PaidExposureForecastSchema = z
  .object({
    budgetPeriod: UtcIntervalSchema,
    budgetLimitUsd: MoneySchema.nullable(),
    billedToDateUsd: MoneySchema,
    billingWatermarkUtc: UtcTimestampSchema,
    uncoveredEstimatedUsd: MoneySchema,
    projectedFutureGrossUsd: MoneySchema,
    totalPeriodGrossUsd: MoneySchema,
    eligibleServicesCoveredByGrantUsd: MoneySchema,
    ineligibleServicesCashUsd: MoneySchema,
    projectedGrantAppliedUsd: MoneySchema,
    remainingGrantAfterPeriodUsd: MoneySchema,
    forfeitedExpiredGrantUsd: MoneySchema,
    projectedNetCashExposureUsd: MoneySchema,
    budgetHeadroomUsd: MoneySchema.nullable(),
    watermarkOverlapUnknown: z.boolean(),
    creditLotBreakdown: z.array(CreditLotProjectionSchema),
  })
  .strict();

export type PaidExposureForecast = z.infer<typeof PaidExposureForecastSchema>;

export const ForecastSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    forecastId: NonEmptyIdSchema,
    accountAlias: AccountAliasSchema,
    accountMode: AccountModeSchema,
    referenceUtc: UtcTimestampSchema,
    horizon: UtcIntervalSchema,
    scenario: z.enum(['baseline', 'proposed-cap']),
    priceVersion: NonEmptyIdSchema,
    detectorVersion: NonEmptyIdSchema,
    isSynthetic: z.boolean(),
    scope: z
      .object({
        accountAlias: AccountAliasSchema,
        region: AwsRegionSchema,
        resourceIds: z.array(NonEmptyIdSchema).min(1),
        services: z.array(ServiceIdSchema).min(1),
      })
      .strict(),
    labels: z
      .object({
        usageBasis: z.literal('observed-usage'),
        billedBasis: z.literal('observed-billed'),
        projectionBasis: z.literal('modeled-projection'),
        avoidableSpendBasis: z.literal('modeled-avoidable-cost'),
      })
      .strict(),
    coverage: z
      .object({
        status: CoverageStatusSchema,
        freshObservationCount: z.number().int().nonnegative(),
        staleReasons: z.array(z.string()),
        missingPrices: z.array(z.string()),
        unpricedObservationIds: z.array(NonEmptyIdSchema),
        meterCoverageStatus: MeterCoverageStatusSchema.optional(),
        missingMeters: z.array(LambdaMeterSchema).optional(),
      })
      .strict(),
    estimatedHourlyBurnUsd: MoneySchema,
    projectedHorizonGrossUsd: MoneySchema,
    residualCostUsd: MoneySchema,
    modeledAvoidableSpendUsd: MoneySchema.nullable(),
    freeRunway: FreeRunwayForecastSchema.nullable(),
    paidExposure: PaidExposureForecastSchema.nullable(),
    assumptions: z.array(z.string()).min(1),
  })
  .strict();

export type Forecast = z.infer<typeof ForecastSchema>;

export const ActionOutcomeSchema = z.enum([
  'denied-protected',
  'denied-digest-mismatch',
  'denied-expired',
  'dry-run-no-mutation',
]);
export type ActionOutcome = z.infer<typeof ActionOutcomeSchema>;

export const ActionResultSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    operationKey: NonEmptyIdSchema,
    proposalId: NonEmptyIdSchema,
    proposalDigest: z.string().regex(/^[a-f0-9]{64}$/),
    outcome: ActionOutcomeSchema,
    authorized: z.boolean(),
    mutated: z.literal(false),
    unchangedStateConfirmed: z.boolean(),
    observedBeforeConfig: z
      .object({
        reservedConcurrentExecutions: z.number().int().nonnegative().nullable(),
        configVersion: NonEmptyIdSchema,
      })
      .strict(),
    observedAfterConfig: z
      .object({
        reservedConcurrentExecutions: z.number().int().nonnegative().nullable(),
        configVersion: NonEmptyIdSchema,
      })
      .strict(),
    reason: z.string().min(1),
    evaluatedAtUtc: UtcTimestampSchema,
  })
  .strict();

export type ActionResult = z.infer<typeof ActionResultSchema>;

export const AuditEntrySchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    sequence: z.number().int().positive(),
    correlationId: NonEmptyIdSchema,
    accountAlias: AccountAliasSchema,
    region: AwsRegionSchema,
    resourceId: NonEmptyIdSchema,
    actorOrPolicyRef: NonEmptyIdSchema,
    proposalDigest: z.string().regex(/^[a-f0-9]{64}$/),
    previousDigest: z.string().regex(/^[a-f0-9]{64}$/),
    entryDigest: z.string().regex(/^[a-f0-9]{64}$/),
    outcome: ActionOutcomeSchema,
    reason: z.string().min(1),
    recordedAtUtc: UtcTimestampSchema,
  })
  .strict();

export type AuditEntry = z.infer<typeof AuditEntrySchema>;

export interface ProposalDigestInput {
  readonly accountAlias: string;
  readonly region: string;
  readonly resourceId: string;
  readonly service: 'aws-lambda';
  readonly mode: 'ask';
  readonly dryRun: boolean;
  readonly action: CatalogAction;
  readonly parameters: { readonly reservedConcurrentExecutions: number };
  readonly observedPreState: {
    readonly reservedConcurrentExecutions: number | null;
    readonly configVersion: string;
  };
  readonly policyVersion: string;
  readonly expiresAtUtc: string;
}

export function canonicalizeProposalForDigest(input: ProposalDigestInput): string {
  return canonicalJson({
    accountAlias: input.accountAlias,
    region: input.region,
    resourceId: input.resourceId,
    service: input.service,
    mode: input.mode,
    dryRun: input.dryRun,
    action: input.action,
    parameters: input.parameters,
    observedPreState: input.observedPreState,
    policyVersion: input.policyVersion,
    expiresAtUtc: input.expiresAtUtc,
  });
}

export interface AuditDigestInput {
  readonly sequence: number;
  readonly correlationId: string;
  readonly accountAlias: string;
  readonly region: string;
  readonly resourceId: string;
  readonly actorOrPolicyRef: string;
  readonly proposalDigest: string;
  readonly previousDigest: string;
  readonly outcome: ActionOutcome;
  readonly reason: string;
  readonly recordedAtUtc: string;
}

export function canonicalizeAuditForDigest(input: AuditDigestInput): string {
  return canonicalJson({
    sequence: input.sequence,
    correlationId: input.correlationId,
    accountAlias: input.accountAlias,
    region: input.region,
    resourceId: input.resourceId,
    actorOrPolicyRef: input.actorOrPolicyRef,
    proposalDigest: input.proposalDigest,
    previousDigest: input.previousDigest,
    outcome: input.outcome,
    reason: input.reason,
    recordedAtUtc: input.recordedAtUtc,
  });
}

export function parseWorkloadIntent(input: unknown): WorkloadIntent {
  return parseWithBoundary('WorkloadIntent', WorkloadIntentSchema, input);
}

export function parseEvidence(input: unknown): Evidence {
  return parseWithBoundary('Evidence', EvidenceSchema, input);
}

export function parseIncident(input: unknown): Incident {
  return parseWithBoundary('Incident', IncidentSchema, input);
}

export function parseProposal(input: unknown): Proposal {
  return parseWithBoundary('Proposal', ProposalSchema, input);
}

export function parseForecast(input: unknown): Forecast {
  return parseWithBoundary('Forecast', ForecastSchema, input);
}

export function parseActionResult(input: unknown): ActionResult {
  return parseWithBoundary('ActionResult', ActionResultSchema, input);
}

export function parseAuditEntry(input: unknown): AuditEntry {
  return parseWithBoundary('AuditEntry', AuditEntrySchema, input);
}
