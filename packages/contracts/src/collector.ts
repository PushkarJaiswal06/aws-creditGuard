import { z } from 'zod';
import {
  AccountAliasSchema,
  AwsRegionSchema,
  CoverageStatusSchema,
  NonEmptyIdSchema,
  SchemaVersionV1Schema,
  UtcIntervalSchema,
  UtcTimestampSchema,
  parseWithBoundary,
  safeParseWithBoundary,
  type BoundaryParseResult,
} from './common.js';
import {
  ActionResultSchema,
  EvidenceSchema,
  ForecastSchema,
  IncidentSchema,
  ProposalSchema,
} from './incident.js';
import {
  LambdaArchitectureSchema,
  LambdaMeterSchema,
  LambdaTriggerTypeSchema,
  LambdaUsageObservationSchema,
  MeterCoverageStatusSchema,
  PartialMeterBucketSchema,
} from './observation.js';

export const IncompleteBucketStatusSchema = z.enum([
  'Complete',
  'PartialData',
  'InternalError',
  'Forbidden',
  'Unsettled',
  'InvalidSample',
  'PaginationTruncated',
]);
export type IncompleteBucketStatus = z.infer<typeof IncompleteBucketStatusSchema>;

export const IncompleteMetricBucketSchema = z
  .object({
    interval: UtcIntervalSchema,
    meter: LambdaMeterSchema,
    statusCode: IncompleteBucketStatusSchema,
    reason: z.string().min(1),
  })
  .strict();

export type IncompleteMetricBucket = z.infer<typeof IncompleteMetricBucketSchema>;

export const LambdaCollectorTargetSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    accountAlias: AccountAliasSchema,
    region: AwsRegionSchema,
    functionName: NonEmptyIdSchema,
    resourceId: NonEmptyIdSchema,
    architecture: LambdaArchitectureSchema,
    allocatedMemoryMb: z.number().int().min(128).max(10240),
    triggerType: LambdaTriggerTypeSchema.optional(),
  })
  .strict();

export type LambdaCollectorTarget = z.infer<typeof LambdaCollectorTargetSchema>;

export const TelemetryCoverageSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    accountAlias: AccountAliasSchema,
    region: AwsRegionSchema,
    resourceId: NonEmptyIdSchema,
    queryWindow: UtcIntervalSchema,
    collectedAtUtc: UtcTimestampSchema,
    periodSeconds: z.number().int().positive(),
    queryStatus: z.enum(['complete', 'partial', 'error']),
    meterCoverageStatus: MeterCoverageStatusSchema,
    requiredMeters: z.array(LambdaMeterSchema).min(1),
    observedMeters: z.array(LambdaMeterSchema),
    missingMeters: z.array(LambdaMeterSchema),
    expectedBucketCount: z.number().int().nonnegative(),
    completeBucketCount: z.number().int().nonnegative(),
    completeBuckets: z.array(UtcIntervalSchema),
    partialMeterBuckets: z.array(PartialMeterBucketSchema),
    missingBuckets: z.array(UtcIntervalSchema),
    unsettledBuckets: z.array(UtcIntervalSchema),
    incompleteBuckets: z.array(IncompleteMetricBucketSchema),
    pagesFetched: z.number().int().nonnegative(),
    duplicateSamplesCollapsed: z.number().int().nonnegative(),
    collectionLagSeconds: z.number().int().nonnegative().nullable(),
    blockedReasons: z.array(z.string()),
  })
  .strict();

export type TelemetryCoverage = z.infer<typeof TelemetryCoverageSchema>;

export const LambdaCollectionResultSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    collectorVersion: NonEmptyIdSchema,
    source: z.literal('cloudwatch-sweep'),
    isSynthetic: z.boolean(),
    target: LambdaCollectorTargetSchema,
    observations: z.array(LambdaUsageObservationSchema),
    incompleteObservations: z.array(LambdaUsageObservationSchema),
    coverage: TelemetryCoverageSchema,
    evidence: EvidenceSchema,
  })
  .strict();

export type LambdaCollectionResult = z.infer<typeof LambdaCollectionResultSchema>;

export const LambdaRuntimeConfigSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    accountAlias: AccountAliasSchema,
    region: AwsRegionSchema,
    functionName: NonEmptyIdSchema,
    resourceId: NonEmptyIdSchema,
    architecture: LambdaArchitectureSchema,
    allocatedMemoryMb: z.number().int().min(128).max(10240),
    reservedConcurrentExecutions: z.number().int().nonnegative().nullable(),
    configVersion: NonEmptyIdSchema,
    observedAtUtc: UtcTimestampSchema,
    lastModifiedUtc: UtcTimestampSchema.nullable(),
    isSynthetic: z.boolean(),
  })
  .strict();

export type LambdaRuntimeConfig = z.infer<typeof LambdaRuntimeConfigSchema>;

export const ReadOnlyIncidentAssessmentSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    isSynthetic: z.boolean(),
    scope: z
      .object({
        accountAlias: AccountAliasSchema,
        region: AwsRegionSchema,
        functionName: NonEmptyIdSchema,
        resourceId: NonEmptyIdSchema,
        service: z.literal('aws-lambda'),
        architecture: LambdaArchitectureSchema,
        allocatedMemoryMb: z.number().int().min(128).max(10240),
        triggerType: LambdaTriggerTypeSchema,
      })
      .strict(),
    sourceTimestamps: z
      .object({
        queryWindow: UtcIntervalSchema,
        collectedAtUtc: UtcTimestampSchema,
        referenceUtc: UtcTimestampSchema,
        lambdaConfigObservedAtUtc: UtcTimestampSchema,
        lambdaConfigLastModifiedUtc: UtcTimestampSchema.nullable(),
        firstUsageBucketStartUtc: UtcTimestampSchema.nullable(),
        lastUsageBucketEndUtc: UtcTimestampSchema.nullable(),
        queueObservedAtUtc: UtcTimestampSchema.nullable(),
        fundingSnapshotOrWatermarkUtc: UtcTimestampSchema,
        collectionLagSeconds: z.number().int().nonnegative().nullable(),
      })
      .strict(),
    missingCoverage: z
      .object({
        queryStatus: z.enum(['complete', 'partial', 'error']),
        meterCoverageStatus: MeterCoverageStatusSchema,
        priceCoverageStatus: CoverageStatusSchema,
        observedMeters: z.array(LambdaMeterSchema),
        missingMeters: z.array(LambdaMeterSchema),
        partialMeterBuckets: z.array(PartialMeterBucketSchema),
        missingBuckets: z.array(UtcIntervalSchema),
        unsettledBuckets: z.array(UtcIntervalSchema),
        incompleteBuckets: z.array(IncompleteMetricBucketSchema),
        missingPrices: z.array(z.string()),
        staleReasons: z.array(z.string()),
      })
      .strict(),
    collection: z
      .object({
        collectorVersion: NonEmptyIdSchema,
        pagesFetched: z.number().int().nonnegative(),
        duplicateSamplesCollapsed: z.number().int().nonnegative(),
        acceptedObservationCount: z.number().int().nonnegative(),
        incompleteObservationCount: z.number().int().nonnegative(),
        evidenceId: NonEmptyIdSchema,
      })
      .strict(),
    incident: IncidentSchema,
    evidence: z.array(EvidenceSchema).min(1),
    proposal: ProposalSchema.nullable(),
    proposalHorizonHours: z.number().finite().positive(),
    proposalDecisionReason: z.string().min(1),
    dryRunCheck: ActionResultSchema.nullable(),
    forecast: ForecastSchema,
    cappedForecast: ForecastSchema.nullable(),
  })
  .strict();

export type ReadOnlyIncidentAssessment = z.infer<typeof ReadOnlyIncidentAssessmentSchema>;

export function parseLambdaCollectorTarget(input: unknown): LambdaCollectorTarget {
  return parseWithBoundary('LambdaCollectorTarget', LambdaCollectorTargetSchema, input);
}

export function parseLambdaRuntimeConfig(input: unknown): LambdaRuntimeConfig {
  return parseWithBoundary('LambdaRuntimeConfig', LambdaRuntimeConfigSchema, input);
}

export function parseTelemetryCoverage(input: unknown): TelemetryCoverage {
  return parseWithBoundary('TelemetryCoverage', TelemetryCoverageSchema, input);
}

export function parseLambdaCollectionResult(input: unknown): LambdaCollectionResult {
  return parseWithBoundary('LambdaCollectionResult', LambdaCollectionResultSchema, input);
}

export function parseReadOnlyIncidentAssessment(input: unknown): ReadOnlyIncidentAssessment {
  return parseWithBoundary('ReadOnlyIncidentAssessment', ReadOnlyIncidentAssessmentSchema, input);
}

export function safeParseLambdaCollectionResult(
  input: unknown,
): BoundaryParseResult<LambdaCollectionResult> {
  return safeParseWithBoundary('LambdaCollectionResult', LambdaCollectionResultSchema, input);
}
