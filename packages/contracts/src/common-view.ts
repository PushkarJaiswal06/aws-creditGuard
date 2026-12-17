import { z } from 'zod';
import {
  AccountAliasSchema,
  AccountModeSchema,
  AwsRegionSchema,
  CoverageStatusSchema,
  DecimalStringSchema,
  MoneySchema,
  NonEmptyIdSchema,
  SchemaVersionV1Schema,
  UtcTimestampSchema,
  parseWithBoundary,
} from './common.js';
import { Ec2InventoryItemSchema } from './ec2.js';
import { EvidenceSchema, ForecastSchema, IncidentStatusSchema } from './incident.js';

export const CommonIncidentTimelineStepSchema = z
  .object({
    utc: UtcTimestampSchema,
    stage: z.enum(['observe', 'investigate', 'decide', 'authorize', 'verify']),
    summary: z.string().min(1),
    isSynthetic: z.boolean(),
  })
  .strict();

export type CommonIncidentTimelineStep = z.infer<typeof CommonIncidentTimelineStepSchema>;

export const CommonIncidentEntrySchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    scenarioId: z.enum(['S01', 'S02']),
    incidentId: NonEmptyIdSchema,
    dedupeKey: NonEmptyIdSchema,
    accountAlias: AccountAliasSchema,
    region: AwsRegionSchema,
    resourceId: NonEmptyIdSchema,
    service: z.enum(['aws-ec2', 'aws-lambda']),
    incidentClass: z.enum(['ec2-forgotten-instance', 'lambda-usage-spike']),
    status: IncidentStatusSchema,
    severity: z.enum(['info', 'low', 'medium', 'high', 'critical']),
    isSynthetic: z.boolean(),
    signalSource: z.enum(['ec2-lifecycle-event', 'cloudwatch-sweep', 'synthetic-replay']),
    timestamps: z
      .object({
        eventAtUtc: UtcTimestampSchema.nullable(),
        receivedAtUtc: UtcTimestampSchema.nullable(),
        recordedAtUtc: UtcTimestampSchema,
        eventToArrivalSeconds: z.number().int().nonnegative().nullable(),
        arrivalToInventorySeconds: z.number().int().nonnegative().nullable(),
        lastObservedUtc: UtcTimestampSchema,
        nextCheckUtc: UtcTimestampSchema,
      })
      .strict(),
    coverage: z
      .object({
        status: CoverageStatusSchema,
        priceVersion: NonEmptyIdSchema,
        missingCoverageReasons: z.array(z.string()),
      })
      .strict(),
    costImpact: z
      .object({
        observedHourlyCostUsd: MoneySchema,
        residualHourlyCostUsd: MoneySchema,
        projectedHorizonGrossUsd: MoneySchema,
        modeledAvoidableSpendUsd: MoneySchema.nullable(),
        horizonHours: DecimalStringSchema,
        usageBasis: z.enum(['observed-lifecycle', 'observed-usage']),
        projectionBasis: z.literal('modeled-projection'),
        avoidableSpendBasis: z.literal('modeled-avoidable-cost'),
      })
      .strict(),
    pendingDecision: z
      .object({
        action: z.enum(['stop-ec2-instance', 'set-lambda-concurrency-cap']).nullable(),
        proposalId: NonEmptyIdSchema.nullable(),
        proposalDigest: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
        dryRun: z.boolean(),
        mode: z.literal('ask'),
        decisionReason: z.string().min(1),
        residualChargesNote: z.string().nullable(),
        undoLimitsNote: z.string().nullable(),
      })
      .strict(),
    explanation: z.string().min(1),
    evidenceIds: z.array(NonEmptyIdSchema).min(1),
    timeline: z.array(CommonIncidentTimelineStepSchema).min(1),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.scenarioId === 'S01') {
      if (val.service !== 'aws-ec2') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['service'],
          message: "Scenario S01 entries must have service 'aws-ec2'",
        });
      }
      if (val.incidentClass !== 'ec2-forgotten-instance') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['incidentClass'],
          message: "Scenario S01 entries must have incidentClass 'ec2-forgotten-instance'",
        });
      }
    } else if (val.scenarioId === 'S02') {
      if (val.service !== 'aws-lambda') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['service'],
          message: "Scenario S02 entries must have service 'aws-lambda'",
        });
      }
      if (val.incidentClass !== 'lambda-usage-spike') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['incidentClass'],
          message: "Scenario S02 entries must have incidentClass 'lambda-usage-spike'",
        });
      }
    }

    const expectedAction =
      val.service === 'aws-ec2' ? 'stop-ec2-instance' : 'set-lambda-concurrency-cap';
    if (val.pendingDecision.action !== null) {
      if (val.pendingDecision.action !== expectedAction) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['pendingDecision', 'action'],
          message: `Service '${val.service}' requires pendingDecision.action '${expectedAction}' or null`,
        });
      }
      if (val.pendingDecision.proposalId === null || val.pendingDecision.proposalDigest === null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['pendingDecision', 'proposalId'],
          message: 'Non-null pendingDecision.action requires proposalId and proposalDigest',
        });
      }
    } else if (val.pendingDecision.proposalId !== null || val.pendingDecision.proposalDigest !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['pendingDecision', 'proposalId'],
        message: 'Null pendingDecision.action must keep proposalId and proposalDigest null',
      });
    }

    if (val.status === 'awaiting-approval' && val.pendingDecision.action === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['pendingDecision', 'action'],
        message: "Entries with status 'awaiting-approval' must include a pendingDecision.action",
      });
    }
  });

export type CommonIncidentEntry = z.infer<typeof CommonIncidentEntrySchema>;

export const CommonIncidentBoardSchema = z
  .object({
    schemaVersion: SchemaVersionV1Schema,
    generatedAtUtc: UtcTimestampSchema,
    accountAlias: AccountAliasSchema,
    accountMode: AccountModeSchema,
    isSynthetic: z.boolean(),
    items: z.array(CommonIncidentEntrySchema),
    ec2Inventory: z.array(Ec2InventoryItemSchema),
    evidence: z.array(EvidenceSchema),
    fundingForecast: ForecastSchema.nullable(),
    summary: z
      .object({
        totalIncidents: z.number().int().nonnegative(),
        awaitingApprovalCount: z.number().int().nonnegative(),
        protectedPreservedCount: z.number().int().nonnegative(),
        insufficientEvidenceCount: z.number().int().nonnegative(),
        totalObservedHourlyBurnUsd: MoneySchema,
        totalModeledAvoidableSpendUsd: MoneySchema,
        avoidableSpendHorizonHours: DecimalStringSchema.optional(),
      })
      .strict(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.summary.totalIncidents !== val.items.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['summary', 'totalIncidents'],
        message: `summary.totalIncidents (${val.summary.totalIncidents}) must equal items.length (${val.items.length})`,
      });
    }

    const awaitingCount = val.items.filter((i) => i.status === 'awaiting-approval').length;
    if (val.summary.awaitingApprovalCount !== awaitingCount) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['summary', 'awaitingApprovalCount'],
        message: `summary.awaitingApprovalCount (${val.summary.awaitingApprovalCount}) must equal matching items (${awaitingCount})`,
      });
    }

    const protectedCount = val.items.filter((i) => i.status === 'protected-preserved').length;
    if (val.summary.protectedPreservedCount !== protectedCount) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['summary', 'protectedPreservedCount'],
        message: `summary.protectedPreservedCount (${val.summary.protectedPreservedCount}) must equal matching items (${protectedCount})`,
      });
    }

    const insufficientCount = val.items.filter((i) => i.status === 'insufficient-evidence').length;
    if (val.summary.insufficientEvidenceCount !== insufficientCount) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['summary', 'insufficientEvidenceCount'],
        message: `summary.insufficientEvidenceCount (${val.summary.insufficientEvidenceCount}) must equal matching items (${insufficientCount})`,
      });
    }

    const evidenceIdSet = new Set(val.evidence.map((e) => e.evidenceId));
    for (let idx = 0; idx < val.items.length; idx++) {
      const item = val.items[idx]!;
      if (item.accountAlias !== val.accountAlias) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['items', idx, 'accountAlias'],
          message: `Item accountAlias '${item.accountAlias}' must match board accountAlias '${val.accountAlias}'`,
        });
      }
      if (item.isSynthetic && !val.isSynthetic) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['isSynthetic'],
          message: 'Board must set isSynthetic=true whenever any included item is synthetic',
        });
      }
      for (const evId of item.evidenceIds) {
        if (!evidenceIdSet.has(evId)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['items', idx, 'evidenceIds'],
            message: `Referenced evidenceId '${evId}' is missing from board.evidence`,
          });
        }
      }
    }

    for (let idx = 0; idx < val.ec2Inventory.length; idx++) {
      const inv = val.ec2Inventory[idx]!;
      if (inv.accountAlias !== val.accountAlias) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['ec2Inventory', idx, 'accountAlias'],
          message: `Inventory accountAlias '${inv.accountAlias}' must match board accountAlias '${val.accountAlias}'`,
        });
      }
      if (inv.isSynthetic && !val.isSynthetic) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['isSynthetic'],
          message: 'Board must set isSynthetic=true whenever any included EC2 inventory item is synthetic',
        });
      }
    }

    if (val.fundingForecast !== null) {
      if (val.fundingForecast.accountAlias !== val.accountAlias) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['fundingForecast', 'accountAlias'],
          message: `fundingForecast.accountAlias '${val.fundingForecast.accountAlias}' must match board accountAlias '${val.accountAlias}'`,
        });
      }
      if (val.fundingForecast.accountMode !== val.accountMode) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['fundingForecast', 'accountMode'],
          message: `fundingForecast.accountMode '${val.fundingForecast.accountMode}' must match board accountMode '${val.accountMode}'`,
        });
      }
    }
  });

export type CommonIncidentBoard = z.infer<typeof CommonIncidentBoardSchema>;

export function parseCommonIncidentEntry(input: unknown): CommonIncidentEntry {
  return parseWithBoundary('CommonIncidentEntry', CommonIncidentEntrySchema, input);
}

export function parseCommonIncidentBoard(input: unknown): CommonIncidentBoard {
  return parseWithBoundary('CommonIncidentBoard', CommonIncidentBoardSchema, input);
}
