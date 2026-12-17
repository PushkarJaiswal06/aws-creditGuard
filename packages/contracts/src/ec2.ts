import { z } from 'zod';
import {
  AccountAliasSchema,
  AwsRegionSchema,
  CoverageStatusSchema,
  DecimalStringSchema,
  MoneySchema,
  NonEmptyIdSchema,
  RoundingModeSchema,
  SchemaVersionV1Schema,
  UtcIntervalSchema,
  UtcTimestampSchema,
  canonicalJson,
  parseWithBoundary,
  safeParseWithBoundary,
  type BoundaryParseResult,
} from './common.js';
import { EvidenceSchema, IncidentStatusSchema, ProtectionStatusSchema } from './incident.js';

export const Ec2InstanceStateSchema = z.enum([
  'pending',
  'running',
  'stopping',
  'stopped',
  'shutting-down',
  'terminated',
]);
export type Ec2InstanceState = z.infer<typeof Ec2InstanceStateSchema>;

export const Ec2OperatingSystemSchema = z.enum(['Linux', 'Windows', 'RHEL']);
export const Ec2VolumeTypeSchema = z.enum([
  'gp3',
  'gp2',
  'io2',
  'io1',
  'st1',
  'sc1',
  'standard',
  'unknown',
]);

export const Ec2AttachedVolumeSchema = z
  .object({
    volumeType: Ec2VolumeTypeSchema,
    sizeGb: z.number().finite().positive(),
  })
  .strict();

export type Ec2AttachedVolume = z.infer<typeof Ec2AttachedVolumeSchema>;

export const Ec2InstanceSpecsSchema = z
  .object({
    instanceType: NonEmptyIdSchema,
    operatingSystem: Ec2OperatingSystemSchema,
    tenancy: z.enum(['shared', 'dedicated', 'host']),
    rootDeviceType: z.enum(['ebs', 'instance-store', 'unknown']),
    attachedEbsGb: z.number().finite().nonnegative(),
    ebsVolumeType: Ec2VolumeTypeSchema,
    attachedEbsVolumes: z.array(Ec2AttachedVolumeSchema).optional(),
    ebsDetailsComplete: z.boolean().optional(),
    stopProtectionKnown: z.boolean().optional(),
    protectedTagDetected: z.boolean().optional(),
    specsWarnings: z.array(z.string().min(1)).optional(),
    elasticIpCount: z.number().int().nonnegative(),
    stopProtectionEnabled: z.boolean(),
    managedByGroup: z.boolean(),
    tags: z.record(z.string().min(1), z.string()).optional(),
  })
  .strict();

export type Ec2InstanceSpecs = z.infer<typeof Ec2InstanceSpecsSchema>;

function containsRawAwsIdentifier(value: string): boolean {
  return (
    /(?<!\d)\d{12}(?!\d)/.test(value) ||
    /arn:aws[a-z-]*:/i.test(value) ||
    /\bi-[a-f0-9]{8,17}\b/i.test(value)
  );
}

export const CreatorAttributionSchema = z
  .object({
    status: z.enum(['verified', 'unknown']),
    principalAlias: NonEmptyIdSchema.nullable(),
    evidenceRef: NonEmptyIdSchema.nullable(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.principalAlias !== null && containsRawAwsIdentifier(val.principalAlias)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['principalAlias'],
        message: 'Creator principalAlias must not contain raw 12-digit AWS account IDs, ARNs, or i- instance IDs',
      });
    }
    if (val.evidenceRef !== null && containsRawAwsIdentifier(val.evidenceRef)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['evidenceRef'],
        message: 'Creator evidenceRef must not contain raw 12-digit AWS account IDs, ARNs, or i- instance IDs',
      });
    }
    if (val.status === 'verified' && (val.principalAlias === null || val.evidenceRef === null)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['principalAlias'],
        message: 'Verified creator attribution requires both principalAlias and evidenceRef',
      });
    }
    if (val.status === 'unknown' && val.principalAlias !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['principalAlias'],
        message: 'Unknown creator attribution must keep principalAlias null',
      });
    }
  });

export type CreatorAttribution = z.infer<typeof CreatorAttributionSchema>;

export const Ec2LifecycleObservationSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    observationKind: z.literal('lifecycle'),
    observationId: NonEmptyIdSchema,
    sourceEventId: NonEmptyIdSchema,
    source: z.enum([
      'eventbridge-ec2-state',
      'cloudtrail-ec2-api',
      'ec2-describe-reconcile',
      'synthetic-replay',
    ]),
    accountAlias: AccountAliasSchema,
    region: AwsRegionSchema,
    service: z.literal('aws-ec2'),
    resourceId: NonEmptyIdSchema,
    state: Ec2InstanceStateSchema,
    eventAtUtc: UtcTimestampSchema,
    receivedAtUtc: UtcTimestampSchema,
    instanceSpecs: Ec2InstanceSpecsSchema,
    creatorAttribution: CreatorAttributionSchema,
    evidenceRefs: z.array(NonEmptyIdSchema).min(1),
    isSynthetic: z.boolean(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (Date.parse(val.receivedAtUtc) < Date.parse(val.eventAtUtc)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['receivedAtUtc'],
        message: 'receivedAtUtc must be at or after eventAtUtc',
      });
    }
  });

export type Ec2LifecycleObservation = z.infer<typeof Ec2LifecycleObservationSchema>;

export const Ec2PriceRateSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    priceVersion: NonEmptyIdSchema,
    rateId: NonEmptyIdSchema,
    service: z.literal('aws-ec2'),
    region: AwsRegionSchema,
    sku: NonEmptyIdSchema,
    meter: z.enum(['ec2-compute', 'ebs-storage', 'public-ipv4']),
    unit: z.enum(['instance-hours', 'gb-months', 'address-hours']),
    dimensions: z
      .object({
        instanceType: NonEmptyIdSchema.optional(),
        operatingSystem: Ec2OperatingSystemSchema.optional(),
        tenancy: z.enum(['shared', 'dedicated', 'host']).optional(),
        ebsVolumeType: Ec2VolumeTypeSchema.optional(),
      })
      .strict(),
    currency: z.literal('USD'),
    ratePerUnitUsd: DecimalStringSchema,
    effectiveInterval: UtcIntervalSchema,
    source: NonEmptyIdSchema,
    roundingMode: RoundingModeSchema,
  })
  .strict()
  .superRefine((val, ctx) => {
    const d = val.dimensions;
    if (val.meter === 'ec2-compute') {
      if (val.unit !== 'instance-hours') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['unit'],
          message: "ec2-compute rates must use unit 'instance-hours'",
        });
      }
      if (!d.instanceType || !d.operatingSystem || !d.tenancy) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['dimensions'],
          message: 'ec2-compute rates require instanceType, operatingSystem, and tenancy dimensions',
        });
      }
      if (d.ebsVolumeType !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['dimensions', 'ebsVolumeType'],
          message: 'ec2-compute rates must not specify ebsVolumeType',
        });
      }
    } else if (val.meter === 'ebs-storage') {
      if (val.unit !== 'gb-months') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['unit'],
          message: "ebs-storage rates must use unit 'gb-months'",
        });
      }
      if (!d.ebsVolumeType) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['dimensions', 'ebsVolumeType'],
          message: 'ebs-storage rates require ebsVolumeType dimension',
        });
      }
      if (d.instanceType !== undefined || d.operatingSystem !== undefined || d.tenancy !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['dimensions'],
          message: 'ebs-storage rates must not specify compute dimensions',
        });
      }
    } else if (val.meter === 'public-ipv4') {
      if (val.unit !== 'address-hours') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['unit'],
          message: "public-ipv4 rates must use unit 'address-hours'",
        });
      }
      if (
        d.instanceType !== undefined ||
        d.operatingSystem !== undefined ||
        d.tenancy !== undefined ||
        d.ebsVolumeType !== undefined
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['dimensions'],
          message: 'public-ipv4 rates must have empty dimensions',
        });
      }
    }
  });

export type Ec2PriceRate = z.infer<typeof Ec2PriceRateSchema>;

export const Ec2PriceCatalogSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    priceVersion: NonEmptyIdSchema,
    publishedAtUtc: UtcTimestampSchema,
    currency: z.literal('USD'),
    rates: z.array(Ec2PriceRateSchema).min(1),
  })
  .strict();

export type Ec2PriceCatalog = z.infer<typeof Ec2PriceCatalogSchema>;

export const Ec2InventoryItemSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    inventoryId: NonEmptyIdSchema,
    accountAlias: AccountAliasSchema,
    region: AwsRegionSchema,
    resourceId: NonEmptyIdSchema,
    service: z.literal('aws-ec2'),
    currentState: Ec2InstanceStateSchema,
    launchAtUtc: UtcTimestampSchema,
    firstEventAtUtc: UtcTimestampSchema,
    firstReceivedAtUtc: UtcTimestampSchema,
    inventoryRecordedAtUtc: UtcTimestampSchema,
    timing: z
      .object({
        eventToArrivalSeconds: z.number().int().nonnegative(),
        arrivalToInventorySeconds: z.number().int().nonnegative(),
        totalProcessingSeconds: z.number().int().nonnegative(),
      })
      .strict(),
    instanceSpecs: Ec2InstanceSpecsSchema,
    creatorAttribution: CreatorAttributionSchema,
    priceVersion: NonEmptyIdSchema,
    computeHourlyUsd: MoneySchema,
    residualStorageHourlyUsd: MoneySchema,
    residualAddressHourlyUsd: MoneySchema,
    totalHourlyRunningUsd: MoneySchema,
    residualHourlyStoppedUsd: MoneySchema,
    coverageStatus: CoverageStatusSchema,
    missingPrices: z.array(z.string()),
    duplicateEventsCollapsed: z.number().int().nonnegative(),
    sourceObservationIds: z.array(NonEmptyIdSchema).min(1),
    isSynthetic: z.boolean(),
  })
  .strict();

export type Ec2InventoryItem = z.infer<typeof Ec2InventoryItemSchema>;

export const Ec2IdlePolicySchema = z
  .object({
    minRunningAgeSeconds: z.number().int().nonnegative(),
    maxCpuPercentForIdle: z.number().finite().min(0).max(100),
    maxNetworkBytesPerHourForIdle: z.number().finite().nonnegative(),
    minActivitySamples: z.number().int().positive(),
    maxActivityAgeSeconds: z.number().int().positive().optional(),
  })
  .strict();

export type Ec2IdlePolicy = z.infer<typeof Ec2IdlePolicySchema>;

export const Ec2ActivitySnapshotSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    accountAlias: AccountAliasSchema,
    region: AwsRegionSchema,
    resourceId: NonEmptyIdSchema,
    observedAtUtc: UtcTimestampSchema,
    window: UtcIntervalSchema,
    maxAgeSeconds: z.number().int().positive(),
    averageCpuPercent: z.number().finite().min(0).max(100),
    networkBytesPerHour: z.number().finite().nonnegative(),
    sampleCount: z.number().int().nonnegative(),
    source: NonEmptyIdSchema,
  })
  .strict()
  .superRefine((val, ctx) => {
    if (Date.parse(val.observedAtUtc) < Date.parse(val.window.endUtc)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['observedAtUtc'],
        message: 'Activity observedAtUtc must be at or after window.endUtc',
      });
    }
  });

export type Ec2ActivitySnapshot = z.infer<typeof Ec2ActivitySnapshotSchema>;

export const Ec2WorkloadIntentSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    intentRevision: z.number().int().positive(),
    accountAlias: AccountAliasSchema,
    region: AwsRegionSchema,
    resourceId: NonEmptyIdSchema,
    service: z.literal('aws-ec2'),
    protectionStatus: ProtectionStatusSchema,
    protectedWindows: z.array(UtcIntervalSchema),
    plannedWorkWindows: z.array(UtcIntervalSchema),
    optedInActions: z.array(z.literal('stop-ec2-instance')),
    expectedState: Ec2InstanceStateSchema,
    protectedTagKeys: z.array(z.string().min(1)).optional(),
    idlePolicy: Ec2IdlePolicySchema.optional(),
    updatedBy: NonEmptyIdSchema,
    updatedAtUtc: UtcTimestampSchema,
  })
  .strict();

export type Ec2WorkloadIntent = z.infer<typeof Ec2WorkloadIntentSchema>;

export const Ec2StopProposalSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    proposalId: NonEmptyIdSchema,
    incidentId: NonEmptyIdSchema,
    accountAlias: AccountAliasSchema,
    region: AwsRegionSchema,
    resourceId: NonEmptyIdSchema,
    service: z.literal('aws-ec2'),
    mode: z.literal('ask'),
    dryRun: z.boolean(),
    action: z.literal('stop-ec2-instance'),
    observedPreState: z
      .object({
        state: Ec2InstanceStateSchema,
        stopProtectionEnabled: z.boolean(),
        rootDeviceType: z.enum(['ebs', 'instance-store']),
        managedByGroup: z.boolean(),
      })
      .strict(),
    expectedEffects: z
      .object({
        horizonHours: DecimalStringSchema,
        baselineHorizonCostUsd: MoneySchema,
        stoppedResidualHorizonCostUsd: MoneySchema,
        estimatedAvoidableCostUsd: MoneySchema,
        residualChargesNote: z.string().min(1),
        undoLimitsNote: z.string().min(1),
      })
      .strict(),
    citedEvidenceIds: z.array(NonEmptyIdSchema).min(1),
    policyVersion: NonEmptyIdSchema,
    expiresAtUtc: UtcTimestampSchema,
    proposalDigest: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

export type Ec2StopProposal = z.infer<typeof Ec2StopProposalSchema>;

export const Ec2IncidentAssessmentSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    isSynthetic: z.boolean(),
    inventoryItem: Ec2InventoryItemSchema,
    incidentId: NonEmptyIdSchema,
    dedupeKey: NonEmptyIdSchema,
    accountAlias: AccountAliasSchema,
    region: AwsRegionSchema,
    resourceId: NonEmptyIdSchema,
    service: z.literal('aws-ec2'),
    class: z.literal('ec2-forgotten-instance'),
    status: IncidentStatusSchema,
    severity: z.enum(['info', 'low', 'medium', 'high', 'critical']),
    firstObservedUtc: UtcTimestampSchema,
    lastObservedUtc: UtcTimestampSchema,
    detectorVersion: NonEmptyIdSchema,
    priceVersion: NonEmptyIdSchema,
    evidence: z.array(EvidenceSchema).min(1),
    proposal: Ec2StopProposalSchema.nullable(),
    proposalDecisionReason: z.string().min(1),
    blockedReasons: z.array(z.string()),
    explanation: z.string().min(1),
  })
  .strict();

export type Ec2IncidentAssessment = z.infer<typeof Ec2IncidentAssessmentSchema>;

export interface Ec2StopProposalDigestInput {
  readonly accountAlias: string;
  readonly region: string;
  readonly resourceId: string;
  readonly service: 'aws-ec2';
  readonly action: 'stop-ec2-instance';
  readonly observedPreState: {
    readonly state: Ec2InstanceState;
    readonly stopProtectionEnabled: boolean;
    readonly rootDeviceType: 'ebs' | 'instance-store';
    readonly managedByGroup: boolean;
  };
  readonly policyVersion: string;
  readonly expiresAtUtc: string;
}

export function canonicalizeEc2ProposalForDigest(input: Ec2StopProposalDigestInput): string {
  return canonicalJson({
    accountAlias: input.accountAlias,
    region: input.region,
    resourceId: input.resourceId,
    service: input.service,
    action: input.action,
    observedPreState: input.observedPreState,
    policyVersion: input.policyVersion,
    expiresAtUtc: input.expiresAtUtc,
  });
}

export function parseEc2LifecycleObservation(input: unknown): Ec2LifecycleObservation {
  return parseWithBoundary('Ec2LifecycleObservation', Ec2LifecycleObservationSchema, input);
}

export function safeParseEc2LifecycleObservation(
  input: unknown,
): BoundaryParseResult<Ec2LifecycleObservation> {
  return safeParseWithBoundary('Ec2LifecycleObservation', Ec2LifecycleObservationSchema, input);
}

export function parseEc2PriceCatalog(input: unknown): Ec2PriceCatalog {
  return parseWithBoundary('Ec2PriceCatalog', Ec2PriceCatalogSchema, input);
}

export function parseEc2WorkloadIntent(input: unknown): Ec2WorkloadIntent {
  return parseWithBoundary('Ec2WorkloadIntent', Ec2WorkloadIntentSchema, input);
}

export function parseEc2InventoryItem(input: unknown): Ec2InventoryItem {
  return parseWithBoundary('Ec2InventoryItem', Ec2InventoryItemSchema, input);
}

export function parseEc2IncidentAssessment(input: unknown): Ec2IncidentAssessment {
  return parseWithBoundary('Ec2IncidentAssessment', Ec2IncidentAssessmentSchema, input);
}

export function parseEc2ActivitySnapshot(input: unknown): Ec2ActivitySnapshot {
  return parseWithBoundary('Ec2ActivitySnapshot', Ec2ActivitySnapshotSchema, input);
}
