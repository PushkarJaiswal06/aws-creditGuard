import { z } from 'zod';
import {
  AwsRegionSchema,
  DecimalStringSchema,
  NonEmptyIdSchema,
  RoundingModeSchema,
  SchemaVersionV1Schema,
  UtcIntervalSchema,
  UtcTimestampSchema,
  parseWithBoundary,
} from './common.js';
import { LambdaArchitectureSchema, LambdaMeterSchema } from './observation.js';

export const PriceRateSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    priceVersion: NonEmptyIdSchema,
    rateId: NonEmptyIdSchema,
    service: z.literal('aws-lambda'),
    region: AwsRegionSchema,
    sku: NonEmptyIdSchema,
    meter: LambdaMeterSchema,
    unit: z.enum(['requests', 'gb-seconds']),
    unitDivisor: z.number().int().positive(),
    dimensions: z
      .object({
        architecture: LambdaArchitectureSchema,
      })
      .strict(),
    currency: z.literal('USD'),
    ratePerUnitDivisorUsd: DecimalStringSchema,
    effectiveInterval: UtcIntervalSchema,
    source: NonEmptyIdSchema,
    roundingMode: RoundingModeSchema,
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.meter === 'lambda-requests' && val.unit !== 'requests') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['unit'],
        message: "Price rate for 'lambda-requests' must use unit 'requests'",
      });
    }
    if (val.meter === 'lambda-duration' && val.unit !== 'gb-seconds') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['unit'],
        message: "Price rate for 'lambda-duration' must use unit 'gb-seconds'",
      });
    }
  });

export type PriceRate = z.infer<typeof PriceRateSchema>;

export const PriceCatalogSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    priceVersion: NonEmptyIdSchema,
    publishedAtUtc: UtcTimestampSchema,
    currency: z.literal('USD'),
    roundingPolicy: z
      .object({
        internalAccumulation: z.literal('exact-rational-bigint'),
        displayScaleDecimals: z.literal(2),
        mode: RoundingModeSchema,
      })
      .strict(),
    rates: z.array(PriceRateSchema).min(1),
  })
  .strict();

export type PriceCatalog = z.infer<typeof PriceCatalogSchema>;

export function parsePriceCatalog(input: unknown): PriceCatalog {
  return parseWithBoundary('PriceCatalog', PriceCatalogSchema, input);
}
