import { z } from 'zod';
import {
  AccountAliasSchema,
  AwsRegionSchema,
  ContractValidationError,
  NonEmptyIdSchema,
  SchemaVersionV1Schema,
  UtcIntervalSchema,
  UtcTimestampSchema,
  parseWithBoundary,
  safeParseWithBoundary,
  type BoundaryParseResult,
} from './common.js';

export const LambdaArchitectureSchema = z.enum(['x86_64', 'arm64']);
export type LambdaArchitecture = z.infer<typeof LambdaArchitectureSchema>;

export const LambdaTriggerTypeSchema = z.enum([
  'sqs',
  'api-gateway',
  'eventbridge',
  'direct',
  'unknown',
]);
export type LambdaTriggerType = z.infer<typeof LambdaTriggerTypeSchema>;

export const LambdaMeterSchema = z.enum(['lambda-requests', 'lambda-duration']);
export type LambdaMeter = z.infer<typeof LambdaMeterSchema>;

export const LambdaUsageUnitSchema = z.enum(['requests', 'ms', 'gb-seconds']);
export type LambdaUsageUnit = z.infer<typeof LambdaUsageUnitSchema>;

export const ObservationCompletenessSchema = z.enum(['complete', 'partial']);
export type ObservationCompleteness = z.infer<typeof ObservationCompletenessSchema>;

export const MeterCoverageStatusSchema = z.enum(['complete', 'partial', 'missing']);
export type MeterCoverageStatus = z.infer<typeof MeterCoverageStatusSchema>;

export const PartialMeterBucketSchema = z
  .object({
    interval: UtcIntervalSchema,
    presentMeters: z.array(LambdaMeterSchema).min(1),
    missingMeters: z.array(LambdaMeterSchema).min(1),
    reason: z.string().min(1),
  })
  .strict();

export type PartialMeterBucket = z.infer<typeof PartialMeterBucketSchema>;

export const MeterCoverageSummarySchema = z
  .object({
    status: MeterCoverageStatusSchema,
    requiredMeters: z.array(LambdaMeterSchema).min(1),
    observedMeters: z.array(LambdaMeterSchema),
    missingMeters: z.array(LambdaMeterSchema),
    partialBuckets: z.array(PartialMeterBucketSchema),
    incompleteObservationIds: z.array(NonEmptyIdSchema),
  })
  .strict();

export type MeterCoverageSummary = z.infer<typeof MeterCoverageSummarySchema>;

export const LambdaUsageObservationSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    observationKind: z.literal('usage'),
    observationId: NonEmptyIdSchema,
    sourceEventId: NonEmptyIdSchema,
    source: z.enum(['cloudwatch-sweep', 'lambda-metric-stream', 'synthetic-replay']),
    accountAlias: AccountAliasSchema,
    region: AwsRegionSchema,
    service: z.literal('aws-lambda'),
    resourceId: NonEmptyIdSchema,
    interval: UtcIntervalSchema,
    receivedAtUtc: UtcTimestampSchema,
    meter: LambdaMeterSchema,
    unit: LambdaUsageUnitSchema,
    quantity: z.number().finite().nonnegative(),
    dimensions: z
      .object({
        architecture: LambdaArchitectureSchema,
        allocatedMemoryMb: z.number().int().min(128).max(10240).optional(),
        triggerType: LambdaTriggerTypeSchema.optional(),
      })
      .strict(),
    evidenceRefs: z.array(NonEmptyIdSchema).min(1),
    completeness: ObservationCompletenessSchema.optional(),
    isSynthetic: z.boolean(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (Date.parse(val.receivedAtUtc) < Date.parse(val.interval.endUtc)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['receivedAtUtc'],
        message: 'receivedAtUtc must be at or after interval.endUtc for a completed bucket',
      });
    }

    if (val.meter === 'lambda-requests') {
      if (val.unit !== 'requests') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['unit'],
          message: "meter 'lambda-requests' requires unit 'requests'",
        });
      }
      if (!Number.isSafeInteger(val.quantity)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['quantity'],
          message: "meter 'lambda-requests' requires a safe non-negative integer quantity",
        });
      }
    }

    if (val.meter === 'lambda-duration') {
      if (val.unit !== 'ms' && val.unit !== 'gb-seconds') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['unit'],
          message: "meter 'lambda-duration' requires unit 'ms' or 'gb-seconds'",
        });
      }
      if (val.unit === 'ms' && val.dimensions.allocatedMemoryMb === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['dimensions', 'allocatedMemoryMb'],
          message: "unit 'ms' requires dimensions.allocatedMemoryMb to convert to GB-seconds",
        });
      }
    }
  });

export type LambdaUsageObservation = z.infer<typeof LambdaUsageObservationSchema>;

export function parseLambdaObservation(input: unknown): LambdaUsageObservation {
  return parseWithBoundary('LambdaUsageObservation', LambdaUsageObservationSchema, input);
}

export function safeParseLambdaObservation(
  input: unknown,
): BoundaryParseResult<LambdaUsageObservation> {
  return safeParseWithBoundary('LambdaUsageObservation', LambdaUsageObservationSchema, input);
}

export function parseLambdaObservations(input: unknown): LambdaUsageObservation[] {
  if (!Array.isArray(input)) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'LambdaUsageObservation[]',
      'Expected an array of Lambda usage observations',
      [{ path: '(root)', message: 'Expected array' }],
    );
  }
  return input.map((item, index) => {
    const result = safeParseLambdaObservation(item);
    if (!result.ok) {
      throw new ContractValidationError(
        result.error.code,
        `LambdaUsageObservation[${index}]`,
        `Observation[${index}]: ${result.error.message}`,
        result.error.issues.map((issue) => ({
          path: `[${index}].${issue.path}`,
          message: issue.message,
        })),
      );
    }
    return result.data;
  });
}
