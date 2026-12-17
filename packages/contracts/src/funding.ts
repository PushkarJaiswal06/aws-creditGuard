import { z } from 'zod';
import {
  AccountAliasSchema,
  DecimalStringSchema,
  NonEmptyIdSchema,
  SchemaVersionV1Schema,
  ServiceIdSchema,
  UtcIntervalSchema,
  UtcTimestampSchema,
  parseWithBoundary,
} from './common.js';

export const CreditLotSchema = z
  .object({
    lotId: NonEmptyIdSchema,
    source: z.enum([
      'aws-freetier-api',
      'aws-billing-credit-grant',
      'manual-owner-input',
      'synthetic-fixture',
    ]),
    isManualInput: z.boolean(),
    currency: z.literal('USD'),
    remainingUsd: DecimalStringSchema,
    observedAtUtc: UtcTimestampSchema,
    expiresAtUtc: UtcTimestampSchema,
    eligibleServices: z.array(ServiceIdSchema).min(1),
  })
  .strict();

export type CreditLot = z.infer<typeof CreditLotSchema>;

export const EventReserveSchema = z
  .object({
    slotName: NonEmptyIdSchema,
    slotInterval: UtcIntervalSchema,
    reservedUsd: DecimalStringSchema,
  })
  .strict();

export type EventReserve = z.infer<typeof EventReserveSchema>;

export const FreeFundingSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    fundingId: NonEmptyIdSchema,
    accountAlias: AccountAliasSchema,
    accountMode: z.literal('free'),
    currency: z.literal('USD'),
    source: z.enum(['aws-freetier-api', 'manual-owner-input', 'synthetic-fixture']),
    isManualInput: z.boolean(),
    availableCreditsUsd: DecimalStringSchema,
    creditsObservedAtUtc: UtcTimestampSchema,
    maxSnapshotAgeSeconds: z.number().int().positive(),
    billingWatermarkUtc: UtcTimestampSchema.nullable(),
    watermarkOverlapKnown: z.boolean(),
    planExpiresAtUtc: UtcTimestampSchema,
    eligibleServices: z.array(ServiceIdSchema).min(1),
    eventReserve: EventReserveSchema.nullable(),
  })
  .strict();

export type FreeFunding = z.infer<typeof FreeFundingSchema>;

export const PaidFundingSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    fundingId: NonEmptyIdSchema,
    accountAlias: AccountAliasSchema,
    accountMode: z.literal('paid'),
    currency: z.literal('USD'),
    source: z.enum(['aws-cost-explorer', 'manual-owner-input', 'synthetic-fixture']),
    isManualInput: z.boolean(),
    budgetPeriod: UtcIntervalSchema,
    budgetLimitUsd: DecimalStringSchema.nullable(),
    billedToDateUsd: DecimalStringSchema,
    billingWatermarkUtc: UtcTimestampSchema,
    maxWatermarkAgeSeconds: z.number().int().positive(),
    creditLots: z.array(CreditLotSchema),
    eventReserve: EventReserveSchema.nullable(),
  })
  .strict();

export type PaidFunding = z.infer<typeof PaidFundingSchema>;

export const FundingSchema = z.discriminatedUnion('accountMode', [
  FreeFundingSchema,
  PaidFundingSchema,
]);

export type Funding = z.infer<typeof FundingSchema>;

export function parseFunding(input: unknown): Funding {
  return parseWithBoundary('Funding', FundingSchema, input);
}
