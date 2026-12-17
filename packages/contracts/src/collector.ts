import { z } from 'zod';
import {
  AccountAliasSchema,
  AwsRegionSchema,
  NonEmptyIdSchema,
  SchemaVersionV1Schema,
  UtcIntervalSchema,
  UtcTimestampSchema,
  parseWithBoundary,
  safeParseWithBoundary,
  type BoundaryParseResult,
} from './common.js';
import { EvidenceSchema } from './incident.js';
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

export function parseLambdaCollectorTarget(input: unknown): LambdaCollectorTarget {
  return parseWithBoundary('LambdaCollectorTarget', LambdaCollectorTargetSchema, input);
}

export function parseTelemetryCoverage(input: unknown): TelemetryCoverage {
  return parseWithBoundary('TelemetryCoverage', TelemetryCoverageSchema, input);
}

export function parseLambdaCollectionResult(input: unknown): LambdaCollectionResult {
  return parseWithBoundary('LambdaCollectionResult', LambdaCollectionResultSchema, input);
}

export function safeParseLambdaCollectionResult(
  input: unknown,
): BoundaryParseResult<LambdaCollectionResult> {
  return safeParseWithBoundary('LambdaCollectionResult', LambdaCollectionResultSchema, input);
}
