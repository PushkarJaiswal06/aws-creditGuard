import { z } from 'zod';
import {
  AccountAliasSchema,
  AwsRegionSchema,
  NonEmptyIdSchema,
  SchemaVersionV1Schema,
  UtcTimestampSchema,
  canonicalJson,
  parseWithBoundary,
} from './common.js';
import {
  CatalogActionSchema,
  EvidenceSchema,
  ForecastSchema,
  IncidentSchema,
  IncidentStatusSchema,
  ProposalSchema,
  ProtectionStatusSchema,
} from './incident.js';
import { LambdaTriggerTypeSchema } from './observation.js';

const HexSha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const AwsAccountIdSchema = z.string().regex(/^\d{12}$/, 'Expected 12-digit AWS account ID');

const RedactedActorIdSchema = NonEmptyIdSchema.refine(
  (value) => !/\d{12}/.test(value) && !/^arn:aws:/i.test(value),
  {
    message: 'actorId must not contain raw 12-digit AWS account IDs or ARNs',
  },
);

export const MfaAssuranceSchema = z.enum(['claim-amr', 'pool-required-totp']);

export type MfaAssurance = z.infer<typeof MfaAssuranceSchema>;

/**
 * Step Functions task tokens are opaque and far longer than ordinary
 * identifiers (observed live: >256 chars). AWS documents 1-2048 characters
 * for SendTaskSuccess/SendTaskFailure taskToken.
 */
export const StepFunctionsTaskTokenSchema = z
  .string()
  .min(1, 'Task token must not be empty')
  .max(2048, 'Task token exceeds the Step Functions maximum length');

export const AuthenticatedActorSchema = z
  .object({
    actorId: RedactedActorIdSchema,
    actorType: z.enum(['human-operator', 'standing-policy-automation']),
    accountAlias: AccountAliasSchema,
    expectedAwsAccountId: AwsAccountIdSchema,
    roles: z.array(NonEmptyIdSchema).min(1),
    authenticatedAtUtc: UtcTimestampSchema,
    sessionExpiresAtUtc: UtcTimestampSchema,
    mfaVerified: z.boolean(),
    mfaAssurance: MfaAssuranceSchema.optional(),
  })
  .strict();

export type AuthenticatedActor = z.infer<typeof AuthenticatedActorSchema>;

export const ResponseVerificationStateSchema = z.enum([
  'not-attempted',
  'attempted-unverified',
  'verified-applied',
  'verified-not-applied',
  'unknown',
]);

export type ResponseVerificationState = z.infer<typeof ResponseVerificationStateSchema>;

export const ResponseOutcomeSchema = z.enum([
  'denied-protected',
  'denied-dry-run-or-paused',
  'denied-expired',
  'denied-declined',
  'denied-unauthenticated-actor',
  'denied-wrong-account',
  'denied-digest-mismatch',
  'denied-approval-already-consumed',
  'denied-undo-already-consumed',
  'denied-callback-token-mismatch',
  'denied-execution-binding-mismatch',
  'denied-missing-trusted-state',
  'denied-lock-conflict',
  'denied-cedar-policy',
  'denied-owner-conflict',
  'denied-untrusted-command',
  'executed-verified',
  'recovered-readback-verified-applied',
  'recovered-readback-not-applied',
  'held-ambiguous-write',
  'investigation-recorded',
]);

export type ResponseOutcome = z.infer<typeof ResponseOutcomeSchema>;

export const LambdaConcurrencySnapshotSchema = z
  .object({
    reservedConcurrentExecutions: z.number().int().nonnegative().nullable(),
    configVersion: NonEmptyIdSchema,
    observedAtUtc: UtcTimestampSchema,
  })
  .strict();

export type LambdaConcurrencySnapshot = z.infer<typeof LambdaConcurrencySnapshotSchema>;

export const ApprovalSubmissionSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    executionId: NonEmptyIdSchema.optional(),
    proposalId: NonEmptyIdSchema,
    proposalDigest: HexSha256Schema,
    accountAlias: AccountAliasSchema,
    region: AwsRegionSchema,
    resourceId: NonEmptyIdSchema,
    service: z.literal('aws-lambda'),
    action: CatalogActionSchema,
    decision: z.enum(['approve', 'decline']),
    actor: AuthenticatedActorSchema,
    decidedAtUtc: UtcTimestampSchema,
    taskToken: StepFunctionsTaskTokenSchema.optional(),
  })
  .strict();

export type ApprovalSubmission = z.infer<typeof ApprovalSubmissionSchema>;

export const DurableApprovalRecordSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    pk: NonEmptyIdSchema,
    sk: NonEmptyIdSchema,
    version: z.number().int().positive(),
    status: z.enum(['PENDING', 'APPROVED_CONSUMED', 'DECLINED', 'EXPIRED']),
    executionId: NonEmptyIdSchema.nullable(),
    proposalId: NonEmptyIdSchema,
    proposalDigest: HexSha256Schema,
    targetKey: NonEmptyIdSchema,
    policyVersion: NonEmptyIdSchema,
    actorId: RedactedActorIdSchema.nullable(),
    actorAccountAlias: AccountAliasSchema.nullable(),
    actorExpectedAwsAccountId: AwsAccountIdSchema.nullable(),
    mfaAssurance: MfaAssuranceSchema.nullable().optional(),
    decision: z.enum(['approve', 'decline']).nullable(),
    decidedAtUtc: UtcTimestampSchema.nullable(),
    expiresAtUtc: UtcTimestampSchema,
    consumedOperationKey: NonEmptyIdSchema.nullable(),
  })
  .strict();

export type DurableApprovalRecord = z.infer<typeof DurableApprovalRecordSchema>;

export const ApprovalOutboxRecordSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    pk: NonEmptyIdSchema,
    sk: NonEmptyIdSchema,
    version: z.number().int().positive(),
    outboxId: NonEmptyIdSchema,
    phase: z.enum(['execute', 'undo']).optional(),
    executionId: NonEmptyIdSchema.nullable(),
    proposalId: NonEmptyIdSchema,
    proposalDigest: HexSha256Schema,
    operationKey: NonEmptyIdSchema,
    decision: z.enum(['approve', 'decline', 'expire', 'undo']),
    taskTokenDigest: HexSha256Schema.nullable(),
    deliveryStatus: z.enum(['PENDING_CALLBACK', 'DELIVERED', 'DEAD_LETTERED']),
    attemptCount: z.number().int().nonnegative(),
    createdAtUtc: UtcTimestampSchema,
    deliveredAtUtc: UtcTimestampSchema.nullable(),
    dispatchClaimedAtUtc: UtcTimestampSchema.nullable().optional(),
    lastError: z.string().min(1).nullable().optional(),
    boundProposal: ProposalSchema.optional(),
    boundUndoRequest: z.lazy(() => UndoRequestSchema).optional(),
  })
  .strict();

export type ApprovalOutboxRecord = z.infer<typeof ApprovalOutboxRecordSchema>;

export const PrivateCallbackRecordSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    pk: NonEmptyIdSchema,
    sk: NonEmptyIdSchema,
    version: z.number().int().positive(),
    executionId: NonEmptyIdSchema,
    phase: z.enum(['execute', 'undo']),
    proposalId: NonEmptyIdSchema,
    proposalDigest: HexSha256Schema,
    expiresAtUtc: UtcTimestampSchema,
    taskToken: StepFunctionsTaskTokenSchema,
    tokenDigest: HexSha256Schema,
    consumed: z.boolean(),
    createdAtUtc: UtcTimestampSchema,
  })
  .strict();

export type PrivateCallbackRecord = z.infer<typeof PrivateCallbackRecordSchema>;

export const StandingPolicySchema = z
  .object({
    standingPolicyId: NonEmptyIdSchema,
    policyVersion: NonEmptyIdSchema,
    accountAlias: AccountAliasSchema,
    region: AwsRegionSchema,
    resourceId: NonEmptyIdSchema,
    action: CatalogActionSchema,
    minConcurrencyCap: z.number().int().nonnegative(),
    maxConcurrencyCap: z.number().int().nonnegative(),
    acceptedByActorId: RedactedActorIdSchema,
    acceptedAtUtc: UtcTimestampSchema,
    expiresAtUtc: UtcTimestampSchema,
    revoked: z.boolean(),
    revokedAtUtc: UtcTimestampSchema.nullable(),
  })
  .strict()
  .superRefine((policy, ctx) => {
    if (policy.minConcurrencyCap > policy.maxConcurrencyCap) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['minConcurrencyCap'],
        message: 'minConcurrencyCap cannot exceed maxConcurrencyCap',
      });
    }
  });

export type StandingPolicy = z.infer<typeof StandingPolicySchema>;

export const CedarPolicyStatementSchema = z
  .object({
    statementId: NonEmptyIdSchema,
    effect: z.enum(['permit', 'forbid']),
    principalType: z.enum(['human-operator', 'standing-policy-automation', 'any']),
    actions: z.array(z.enum(['set-lambda-concurrency-cap', 'undo-lambda-concurrency-cap'])).min(1),
    accountAlias: AccountAliasSchema.optional(),
    region: AwsRegionSchema.optional(),
    resourceId: NonEmptyIdSchema.optional(),
    requireDryRunFalse: z.boolean().optional(),
    forbidWhenPaused: z.boolean().optional(),
    forbidWhenProtected: z.boolean().optional(),
    minConcurrencyCap: z.number().int().nonnegative().optional(),
    maxConcurrencyCap: z.number().int().nonnegative().optional(),
  })
  .strict();

export type CedarPolicyStatement = z.infer<typeof CedarPolicyStatementSchema>;

export const CedarPolicySetSchema = z
  .object({
    policySetId: NonEmptyIdSchema,
    policyVersion: NonEmptyIdSchema,
    statements: z.array(CedarPolicyStatementSchema).min(1),
  })
  .strict();

export type CedarPolicySet = z.infer<typeof CedarPolicySetSchema>;

export const CedarDecisionSchema = z
  .object({
    decision: z.enum(['permit', 'deny']),
    policyVersion: NonEmptyIdSchema,
    matchedPermitStatements: z.array(NonEmptyIdSchema),
    matchedForbidStatements: z.array(NonEmptyIdSchema),
    reasons: z.array(z.string().min(1)).min(1),
  })
  .strict();

export type CedarDecision = z.infer<typeof CedarDecisionSchema>;

/**
 * Trusted list of Lambda functions the scheduled investigator sweeps each run.
 * Written by setup from live discovery; each target still needs its own
 * trusted intent and control record, and only opted-in targets may be acted on.
 */
export const FleetRegistrySchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    accountAlias: AccountAliasSchema,
    region: AwsRegionSchema,
    targets: z
      .array(
        z
          .object({
            resourceId: z.string().regex(/^lambda:[A-Za-z0-9-_]{1,64}$/),
            functionName: z.string().regex(/^[A-Za-z0-9-_]{1,64}$/),
          })
          .strict(),
      )
      .max(50),
    updatedAtUtc: UtcTimestampSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    for (const [i, t] of value.targets.entries()) {
      if (t.resourceId !== `lambda:${t.functionName}`) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['targets', i], message: 'resourceId must match functionName' });
      }
      if (seen.has(t.resourceId)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['targets', i], message: 'Duplicate target' });
      }
      seen.add(t.resourceId);
    }
  });

export type FleetRegistry = z.infer<typeof FleetRegistrySchema>;

/**
 * An operator's console settings (Free/Paid view, budget, alert contact). Display-only: no
 * response component reads them, so they never widen what the Guard may do. Written only by
 * the scoped operator-write worker after JWT + MFA + trusted-actor checks.
 */
export const OperatorSettingsSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    accountAlias: AccountAliasSchema,
    actorId: z.string().min(1).max(128).regex(/^[A-Za-z0-9._:@-]+$/),
    accountMode: z.enum(['free', 'paid']),
    monthlyBudgetUsd: z.number().nonnegative().max(1_000_000).nullable(),
    monitoredRegions: z.array(AwsRegionSchema).max(20),
    notificationContact: z.string().max(254).nullable(),
    updatedAtUtc: UtcTimestampSchema,
  })
  .strict();

export type OperatorSettings = z.infer<typeof OperatorSettingsSchema>;

export const ResponseControlStateSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    accountAlias: AccountAliasSchema,
    expectedAwsAccountId: AwsAccountIdSchema,
    region: AwsRegionSchema,
    resourceId: NonEmptyIdSchema,
    protectionStatus: ProtectionStatusSchema,
    globalPause: z.boolean(),
    dryRun: z.boolean(),
    emergencyBrakeEnabled: z.boolean(),
    policyVersion: NonEmptyIdSchema,
    standingPolicies: z.array(StandingPolicySchema),
    cedarPolicySet: CedarPolicySetSchema,
    updatedAtUtc: UtcTimestampSchema,
  })
  .strict();

export type ResponseControlState = z.infer<typeof ResponseControlStateSchema>;

export const OperationRecordSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    pk: NonEmptyIdSchema,
    sk: NonEmptyIdSchema,
    version: z.number().int().positive(),
    executionId: NonEmptyIdSchema.nullable(),
    operationKey: NonEmptyIdSchema,
    idempotencyKey: NonEmptyIdSchema,
    phase: z.enum(['execute', 'undo']),
    status: z.enum([
      'RESERVED',
      'DISPATCHED',
      'VERIFIED_APPLIED',
      'VERIFIED_NOT_APPLIED',
      'AMBIGUOUS_HELD',
      'DENIED',
    ]),
    accountAlias: AccountAliasSchema,
    region: AwsRegionSchema,
    resourceId: NonEmptyIdSchema,
    targetKey: NonEmptyIdSchema,
    proposalId: NonEmptyIdSchema,
    proposalDigest: HexSha256Schema,
    proposalDryRun: z.boolean(),
    policyVersion: NonEmptyIdSchema,
    expiresAtUtc: UtcTimestampSchema,
    priorOperationKey: NonEmptyIdSchema.nullable(),
    beforeConfig: LambdaConcurrencySnapshotSchema,
    intendedConfig: LambdaConcurrencySnapshotSchema,
    afterConfig: LambdaConcurrencySnapshotSchema.nullable(),
    createdAtUtc: UtcTimestampSchema,
    updatedAtUtc: UtcTimestampSchema,
  })
  .strict();

export type OperationRecord = z.infer<typeof OperationRecordSchema>;

export const TargetLockRecordSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    pk: NonEmptyIdSchema,
    sk: NonEmptyIdSchema,
    version: z.number().int().positive(),
    targetKey: NonEmptyIdSchema,
    activeOperationKey: NonEmptyIdSchema.nullable(),
    heldDueToUncertainty: z.boolean(),
    holdOperationKey: NonEmptyIdSchema.nullable(),
    holdReason: z.string().nullable(),
    lockedAtUtc: UtcTimestampSchema.nullable(),
    updatedAtUtc: UtcTimestampSchema,
  })
  .strict();

export type TargetLockRecord = z.infer<typeof TargetLockRecordSchema>;

export const DurableActionResultSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    operationKey: NonEmptyIdSchema,
    idempotencyKey: NonEmptyIdSchema,
    phase: z.enum(['execute', 'undo']),
    proposalId: NonEmptyIdSchema,
    proposalDigest: HexSha256Schema,
    priorOperationKey: NonEmptyIdSchema.nullable(),
    outcome: ResponseOutcomeSchema,
    verificationState: ResponseVerificationStateSchema,
    authorized: z.boolean(),
    writeAttempted: z.boolean(),
    mutationConfirmed: z.boolean(),
    unchangedStateConfirmed: z.boolean(),
    heldForReview: z.boolean(),
    observedBeforeConfig: LambdaConcurrencySnapshotSchema,
    intendedConfig: LambdaConcurrencySnapshotSchema,
    observedAfterConfig: LambdaConcurrencySnapshotSchema.nullable(),
    readBackAtUtc: UtcTimestampSchema.nullable(),
    cedarDecision: CedarDecisionSchema,
    reason: z.string().min(1),
    evaluatedAtUtc: UtcTimestampSchema,
  })
  .strict()
  .superRefine((res, ctx) => {
    if (
      (res.verificationState === 'attempted-unverified' || res.verificationState === 'unknown') &&
      res.unchangedStateConfirmed
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['unchangedStateConfirmed'],
        message:
          'Ambiguous or unknown verification states must never claim unchangedStateConfirmed: true',
      });
    }
    if (
      (res.verificationState === 'attempted-unverified' || res.verificationState === 'unknown') &&
      !res.heldForReview
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['heldForReview'],
        message: 'Ambiguous or unknown verification states must hold further mutations for review',
      });
    }
    if (res.mutationConfirmed && res.unchangedStateConfirmed) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['mutationConfirmed'],
        message: 'mutationConfirmed and unchangedStateConfirmed cannot both be true',
      });
    }
  });

export type DurableActionResult = z.infer<typeof DurableActionResultSchema>;

export const DurableAuditEntrySchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    sequence: z.number().int().positive(),
    correlationId: NonEmptyIdSchema,
    accountAlias: AccountAliasSchema,
    region: AwsRegionSchema,
    resourceId: NonEmptyIdSchema,
    actorOrPolicyRef: RedactedActorIdSchema,
    phase: z.enum(['approval', 'execute', 'recovery', 'verification', 'undo']),
    operationKey: NonEmptyIdSchema,
    proposalDigest: HexSha256Schema,
    previousDigest: HexSha256Schema,
    entryDigest: HexSha256Schema,
    outcome: ResponseOutcomeSchema,
    verificationState: ResponseVerificationStateSchema,
    mfaAssurance: MfaAssuranceSchema.optional(),
    reason: z.string().min(1),
    recordedAtUtc: UtcTimestampSchema,
  })
  .strict();

export type DurableAuditEntry = z.infer<typeof DurableAuditEntrySchema>;

export interface DurableAuditDigestInput {
  readonly sequence: number;
  readonly correlationId: string;
  readonly accountAlias: string;
  readonly region: string;
  readonly resourceId: string;
  readonly actorOrPolicyRef: string;
  readonly phase: 'approval' | 'execute' | 'recovery' | 'verification' | 'undo';
  readonly operationKey: string;
  readonly proposalDigest: string;
  readonly previousDigest: string;
  readonly outcome: ResponseOutcome;
  readonly verificationState: ResponseVerificationState;
  readonly mfaAssurance?: MfaAssurance;
  readonly reason: string;
  readonly recordedAtUtc: string;
}

export function canonicalizeDurableAuditForDigest(input: DurableAuditDigestInput): string {
  return canonicalJson({
    sequence: input.sequence,
    correlationId: input.correlationId,
    accountAlias: input.accountAlias,
    region: input.region,
    resourceId: input.resourceId,
    actorOrPolicyRef: input.actorOrPolicyRef,
    phase: input.phase,
    operationKey: input.operationKey,
    proposalDigest: input.proposalDigest,
    previousDigest: input.previousDigest,
    outcome: input.outcome,
    verificationState: input.verificationState,
    ...(input.mfaAssurance !== undefined ? { mfaAssurance: input.mfaAssurance } : {}),
    reason: input.reason,
    recordedAtUtc: input.recordedAtUtc,
  });
}

export interface UndoDigestInput {
  readonly undoProposalId: string;
  readonly executionId: string;
  readonly originalOperationKey: string;
  readonly originalProposalId: string;
  readonly originalProposalDigest: string;
  readonly accountAlias: string;
  readonly region: string;
  readonly resourceId: string;
  readonly service: 'aws-lambda';
  readonly action: 'undo-lambda-concurrency-cap';
  readonly dryRun: boolean;
  readonly expectedCurrentConfig: {
    readonly reservedConcurrentExecutions: number | null;
    readonly configVersion: string;
  };
  readonly restoreTargetConfig: {
    readonly reservedConcurrentExecutions: number | null;
    readonly configVersion: string;
  };
  readonly policyVersion: string;
  readonly expiresAtUtc: string;
}

export function canonicalizeUndoForDigest(input: UndoDigestInput): string {
  return canonicalJson({
    undoProposalId: input.undoProposalId,
    executionId: input.executionId,
    originalOperationKey: input.originalOperationKey,
    originalProposalId: input.originalProposalId,
    originalProposalDigest: input.originalProposalDigest,
    accountAlias: input.accountAlias,
    region: input.region,
    resourceId: input.resourceId,
    service: input.service,
    action: input.action,
    dryRun: input.dryRun,
    expectedCurrentConfig: input.expectedCurrentConfig,
    restoreTargetConfig: input.restoreTargetConfig,
    policyVersion: input.policyVersion,
    expiresAtUtc: input.expiresAtUtc,
  });
}

const UndoConfigExpectationSchema = z
  .object({
    reservedConcurrentExecutions: z.number().int().nonnegative().nullable(),
    configVersion: NonEmptyIdSchema,
  })
  .strict();

export const UndoRequestSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    undoProposalId: NonEmptyIdSchema,
    executionId: NonEmptyIdSchema,
    originalOperationKey: NonEmptyIdSchema,
    originalProposalId: NonEmptyIdSchema,
    originalProposalDigest: HexSha256Schema,
    accountAlias: AccountAliasSchema,
    region: AwsRegionSchema,
    resourceId: NonEmptyIdSchema,
    service: z.literal('aws-lambda'),
    action: z.literal('undo-lambda-concurrency-cap'),
    dryRun: z.boolean(),
    expectedCurrentConfig: UndoConfigExpectationSchema,
    restoreTargetConfig: UndoConfigExpectationSchema,
    policyVersion: NonEmptyIdSchema,
    expiresAtUtc: UtcTimestampSchema,
    undoDigest: HexSha256Schema,
    actor: AuthenticatedActorSchema,
    decidedAtUtc: UtcTimestampSchema,
    reason: z.string().min(1),
  })
  .strict();

export type UndoRequest = z.infer<typeof UndoRequestSchema>;

export const DurableUndoApprovalRecordSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    pk: NonEmptyIdSchema,
    sk: NonEmptyIdSchema,
    version: z.number().int().positive(),
    status: z.enum(['PENDING', 'APPROVED_CONSUMED', 'DECLINED', 'EXPIRED']),
    undoProposalId: NonEmptyIdSchema,
    executionId: NonEmptyIdSchema,
    originalOperationKey: NonEmptyIdSchema,
    originalProposalId: NonEmptyIdSchema,
    originalProposalDigest: HexSha256Schema,
    undoDigest: HexSha256Schema,
    targetKey: NonEmptyIdSchema,
    policyVersion: NonEmptyIdSchema,
    actorId: RedactedActorIdSchema.nullable(),
    actorAccountAlias: AccountAliasSchema.nullable(),
    actorExpectedAwsAccountId: AwsAccountIdSchema.nullable(),
    decidedAtUtc: UtcTimestampSchema.nullable(),
    expiresAtUtc: UtcTimestampSchema,
    consumedUndoOperationKey: NonEmptyIdSchema.nullable(),
  })
  .strict();

export type DurableUndoApprovalRecord = z.infer<typeof DurableUndoApprovalRecordSchema>;

export const FollowUpTelemetrySampleSchema = z
  .object({
    accountAlias: AccountAliasSchema,
    region: AwsRegionSchema,
    resourceId: NonEmptyIdSchema,
    observedAtUtc: UtcTimestampSchema,
    windowEndUtc: UtcTimestampSchema,
    intervalDurationSeconds: z.number().int().positive(),
    maxAgeSeconds: z.number().int().positive(),
    coverageStatus: z.enum(['complete', 'partial', 'unknown']),
    hourlyBurnUsd: z.number().finite().nonnegative(),
    requestsPerMinute: z.number().finite().nonnegative().optional(),
  })
  .strict();

export type FollowUpTelemetrySample = z.infer<typeof FollowUpTelemetrySampleSchema>;

export const FollowUpQueueSampleSchema = z
  .object({
    accountAlias: AccountAliasSchema,
    region: AwsRegionSchema,
    resourceId: NonEmptyIdSchema,
    queuedItems: z.number().int().nonnegative(),
    oldestItemAgeSeconds: z.number().int().nonnegative(),
    backlogTrend: z.enum(['draining', 'growing', 'halted']),
    observedAtUtc: UtcTimestampSchema,
    maxAgeSeconds: z.number().int().positive(),
  })
  .strict();

export type FollowUpQueueSample = z.infer<typeof FollowUpQueueSampleSchema>;

export const FollowUpVerificationResultSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    incidentId: NonEmptyIdSchema,
    operationKey: NonEmptyIdSchema,
    verificationPhase: z.enum(['post-cap', 'post-undo']),
    expectedReservedConcurrency: z.number().int().nonnegative().nullable(),
    triggerType: LambdaTriggerTypeSchema,
    telemetryStatus: z.enum(['fresh-comparable', 'stale-or-future', 'incomplete-coverage', 'missing']),
    queueEvidenceStatus: z.enum(['fresh', 'stale-or-future', 'missing', 'not-applicable']),
    configurationVerified: z.boolean(),
    burnReductionVerified: z.boolean(),
    workloadHealthy: z.boolean(),
    incidentOutcomeStatus: z.enum([
      'recovered',
      'open-backlog-growing',
      'open-burn-not-reduced',
      'open-telemetry-uncertain',
      'open-queue-evidence-missing',
      'open-action-held',
      'conflict-preserved',
      'denied',
    ]),
    backlogTrend: z.enum(['draining', 'growing', 'halted', 'missing', 'not-applicable']),
    queuedItems: z.number().int().nonnegative().nullable(),
    oldestItemAgeSeconds: z.number().int().nonnegative().nullable(),
    observedHourlyBurnUsd: z.string().min(1).nullable(),
    reason: z.string().min(1),
    verifiedAtUtc: UtcTimestampSchema,
  })
  .strict();

export type FollowUpVerificationResult = z.infer<typeof FollowUpVerificationResultSchema>;

export const StepFunctionsStateNameSchema = z.enum([
  'WaitForApprovalCallback',
  'ConsumeApprovalAndLock',
  'EvaluateCedarAndPreCheck',
  'ExecuteCatalogAction',
  'CheckExecuteOutcome',
  'RecoverAmbiguousAction',
  'VerifyRecoveryOutcome',
  'WaitForSettledMetrics',
  'VerifyPostActionAndBacklog',
  'EvaluatePostCapVerification',
  'AwaitingExplicitUndo',
  'VerifyUndoConflictAndPreCheck',
  'ExecuteUndoAction',
  'RecoverAmbiguousUndo',
  'VerifyUndoReadBack',
  'WaitForSettledPostUndoWork',
  'VerifyPostUndoWork',
  'EvaluatePostUndoVerification',
  'Completed',
  'HeldForHumanReview',
  'DeniedOrExpired',
]);

export type StepFunctionsStateName = z.infer<typeof StepFunctionsStateNameSchema>;

export const StepFunctionsExecutionSnapshotSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    version: z.number().int().positive(),
    executionId: NonEmptyIdSchema,
    stateMachineType: z.literal('STANDARD'),
    currentState: StepFunctionsStateNameSchema,
    incidentId: NonEmptyIdSchema,
    proposalId: NonEmptyIdSchema,
    proposalDigest: HexSha256Schema,
    targetKey: NonEmptyIdSchema,
    taskTokenDigest: HexSha256Schema.nullable(),
    executeOperationKey: NonEmptyIdSchema.nullable(),
    undoOperationKey: NonEmptyIdSchema.nullable(),
    lastActionResult: DurableActionResultSchema.nullable(),
    lastFollowUpVerification: FollowUpVerificationResultSchema.nullable(),
    auditSequenceHead: z.number().int().nonnegative(),
    auditCheckpointDigest: HexSha256Schema,
    transitionHistory: z.array(
      z
        .object({
          fromState: StepFunctionsStateNameSchema,
          toState: StepFunctionsStateNameSchema,
          atUtc: UtcTimestampSchema,
          note: z.string().min(1),
        })
        .strict(),
    ),
    updatedAtUtc: UtcTimestampSchema,
  })
  .strict();

export type StepFunctionsExecutionSnapshot = z.infer<typeof StepFunctionsExecutionSnapshotSchema>;

export const VerifiedSessionClaimsSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    issuer: NonEmptyIdSchema,
    subjectId: RedactedActorIdSchema,
    username: NonEmptyIdSchema.optional(),
    accountAlias: AccountAliasSchema,
    expectedAwsAccountId: AwsAccountIdSchema,
    roles: z.array(NonEmptyIdSchema).min(1),
    authTimeUtc: UtcTimestampSchema,
    expiresAtUtc: UtcTimestampSchema,
    amr: z.array(NonEmptyIdSchema),
    mfaAssurance: MfaAssuranceSchema.optional(),
    tokenId: NonEmptyIdSchema,
  })
  .strict()
  .superRefine((claims, ctx) => {
    // Allow empty `amr` ONLY when server-side pool-level MFA + AdminGetUser TOTP check succeeded.
    // Never synthesize `amr: ['mfa']` when the token did not carry one.
    if (claims.mfaAssurance === 'pool-required-totp') {
      return;
    }
    if (claims.amr.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['amr'],
        message: 'Array must contain at least 1 element(s) unless mfaAssurance is pool-required-totp',
      });
    }
  });

export type VerifiedSessionClaims = z.infer<typeof VerifiedSessionClaimsSchema>;

export const IncidentRevisionRecordSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    incidentId: NonEmptyIdSchema,
    revision: z.number().int().positive(),
    accountAlias: AccountAliasSchema,
    region: AwsRegionSchema,
    resourceId: NonEmptyIdSchema,
    service: z.enum(['aws-lambda', 'aws-ec2']),
    status: IncidentStatusSchema,
    provenance: z.enum(['aws-live', 'synthetic-fixture']),
    evidence: z.array(EvidenceSchema),
    incident: IncidentSchema.optional(),
    fundingForecast: ForecastSchema.optional(),
    proposal: ProposalSchema.nullable(),
    outstandingQuestion: z.string().min(1).nullable(),
    recordedAtUtc: UtcTimestampSchema,
  })
  .strict();

export type IncidentRevisionRecord = z.infer<typeof IncidentRevisionRecordSchema>;

export const IncidentWakeLeaseSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    pk: NonEmptyIdSchema,
    sk: NonEmptyIdSchema,
    version: z.number().int().positive(),
    incidentId: NonEmptyIdSchema,
    revision: z.number().int().positive(),
    status: z.enum(['LEASED', 'COMPLETED']),
    leaseOwner: NonEmptyIdSchema,
    leasedAtUtc: UtcTimestampSchema,
    leaseExpiresAtUtc: UtcTimestampSchema,
    completedAtUtc: UtcTimestampSchema.nullable(),
    investigationSource: z.enum(['deterministic', 'strands']).nullable(),
    fallbackReason: z.string().min(1).nullable(),
  })
  .strict();

export type IncidentWakeLease = z.infer<typeof IncidentWakeLeaseSchema>;

export const InvestigationResultRecordSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    pk: NonEmptyIdSchema,
    sk: NonEmptyIdSchema,
    incidentId: NonEmptyIdSchema,
    revision: z.number().int().positive(),
    accountAlias: AccountAliasSchema,
    region: AwsRegionSchema,
    resourceId: NonEmptyIdSchema,
    source: z.enum(['deterministic', 'strands']),
    decision: z.enum(['review-existing-proposal', 'investigate-further', 'monitor']),
    evidenceIds: z.array(NonEmptyIdSchema).min(1),
    explanation: z.string().min(1),
    proposalId: NonEmptyIdSchema.nullable(),
    fallbackReason: z.string().min(1).nullable(),
    recordedAtUtc: UtcTimestampSchema,
  })
  .strict();

export type InvestigationResultRecord = z.infer<typeof InvestigationResultRecordSchema>;

export function parseApprovalSubmission(input: unknown): ApprovalSubmission {
  return parseWithBoundary('ApprovalSubmission', ApprovalSubmissionSchema, input);
}

export function parseResponseControlState(input: unknown): ResponseControlState {
  return parseWithBoundary('ResponseControlState', ResponseControlStateSchema, input);
}

export function parseDurableActionResult(input: unknown): DurableActionResult {
  return parseWithBoundary('DurableActionResult', DurableActionResultSchema, input);
}

export function parseDurableAuditEntry(input: unknown): DurableAuditEntry {
  return parseWithBoundary('DurableAuditEntry', DurableAuditEntrySchema, input);
}

export function parseUndoRequest(input: unknown): UndoRequest {
  return parseWithBoundary('UndoRequest', UndoRequestSchema, input);
}

export function parseFollowUpVerificationResult(input: unknown): FollowUpVerificationResult {
  return parseWithBoundary('FollowUpVerificationResult', FollowUpVerificationResultSchema, input);
}
