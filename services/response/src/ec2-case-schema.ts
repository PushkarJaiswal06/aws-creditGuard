/**
 * Durable EC2 case and inventory-view records (kept free of store imports to avoid cycles).
 */
import { z } from 'zod';
import {
  AccountAliasSchema,
  AwsRegionSchema,
  Ec2IncidentAssessmentSchema,
  NonEmptyIdSchema,
  SchemaVersionV1Schema,
  UtcTimestampSchema,
} from '@credit-guard/contracts';

export const EC2_POLICY_VERSION = 'ec2-stop-policy-v1';
export const EC2_CASE_ACTIVE_STATUSES = [
  'awaiting-approval',
  'approved',
  'stopping',
  'stopped-verified',
  'stop-unverified',
  'undo-requested',
  'starting',
  'undo-unverified',
] as const;
export const Ec2CaseStatusSchema = z.enum([
  ...EC2_CASE_ACTIVE_STATUSES,
  'declined',
  'expired',
  'refused',
  'restored-verified',
]);
export type Ec2CaseStatus = z.infer<typeof Ec2CaseStatusSchema>;

const InstanceIdSchema = z.string().regex(/^i-[a-f0-9]{8,17}$/);
const DisplayNameSchema = z.string().max(64).nullable();

export const Ec2CaseRecordSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    caseId: NonEmptyIdSchema,
    incidentId: NonEmptyIdSchema,
    accountAlias: AccountAliasSchema,
    region: AwsRegionSchema,
    resourceId: NonEmptyIdSchema,
    instanceId: InstanceIdSchema,
    displayName: DisplayNameSchema,
    instanceType: NonEmptyIdSchema,
    launchTimeUtc: UtcTimestampSchema,
    assessment: Ec2IncidentAssessmentSchema,
    status: Ec2CaseStatusSchema,
    version: z.number().int().positive(),
    approvedBy: NonEmptyIdSchema.nullable(),
    approvedAtUtc: UtcTimestampSchema.nullable(),
    mfaAssurance: z.enum(['claim-amr', 'pool-required-totp']).nullable(),
    undoBy: NonEmptyIdSchema.nullable(),
    undoAtUtc: UtcTimestampSchema.nullable(),
    lastReason: z.string().min(1).max(1000),
    events: z
      .array(
        z
          .object({ atUtc: UtcTimestampSchema, status: Ec2CaseStatusSchema, reason: z.string().max(1000) })
          .strict(),
      )
      .max(40),
    createdAtUtc: UtcTimestampSchema,
    updatedAtUtc: UtcTimestampSchema,
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.assessment.proposal === null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['assessment'], message: 'EC2 case requires a proposal' });
    } else if (val.assessment.proposal.proposalId !== val.caseId) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['caseId'], message: 'caseId must equal proposalId' });
    }
    if (val.assessment.resourceId !== val.resourceId) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['resourceId'], message: 'Case scope mismatch' });
    }
  });
export type Ec2CaseRecord = z.infer<typeof Ec2CaseRecordSchema>;

export const Ec2InventoryViewSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    accountAlias: AccountAliasSchema,
    region: AwsRegionSchema,
    resourceId: NonEmptyIdSchema,
    instanceId: InstanceIdSchema,
    displayName: DisplayNameSchema,
    instanceType: NonEmptyIdSchema,
    state: z.string().min(1),
    launchTimeUtc: UtcTimestampSchema,
    protection: z.enum(['opted-in', 'protected', 'unmanaged']),
    runningHourlyUsd: z.string().nullable(),
    stoppedResidualHourlyUsd: z.string().nullable(),
    assessmentStatus: z.string().min(1),
    explanation: z.string().max(2000),
    blockedReasons: z.array(z.string().max(500)).max(8),
    detectedVia: z.enum(['eventbridge', 'sweep']),
    firstSeenUtc: UtcTimestampSchema,
    launchToDetectSeconds: z.number().int().nonnegative().nullable(),
    lastSweepUtc: UtcTimestampSchema,
    openCaseId: NonEmptyIdSchema.nullable(),
  })
  .strict();
export type Ec2InventoryView = z.infer<typeof Ec2InventoryViewSchema>;

export interface Ec2CaseStore {
  putEc2InventoryView(view: Ec2InventoryView): Promise<void>;
  listEc2InventoryViews(accountAlias: string, region: string): Promise<readonly Ec2InventoryView[]>;
  putEc2CaseIfAbsent(record: Ec2CaseRecord): Promise<void>;
  getEc2Case(accountAlias: string, region: string, caseId: string): Promise<Ec2CaseRecord | null>;
  replaceEc2CaseConditionally(previous: Ec2CaseRecord, next: Ec2CaseRecord): Promise<void>;
  listEc2Cases(accountAlias: string, region: string): Promise<readonly Ec2CaseRecord[]>;
}

