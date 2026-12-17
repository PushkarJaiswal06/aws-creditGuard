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
  canonicalJson,
  parseWithBoundary,
} from './common.js';
import { Ec2InventoryItemSchema } from './ec2.js';
import {
  EvidenceSchema,
  ForecastSchema,
  IncidentStatusSchema,
  type Evidence,
} from './incident.js';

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
    dataOrigin: z.enum(['synthetic', 'real']),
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
        approvalClassification: z.enum([
          'simulated-approval',
          'live-approval',
          'simulated-non-actionable',
          'live-non-actionable',
        ]),
        decisionReason: z.string().min(1),
        residualChargesNote: z.string().nullable(),
        undoLimitsNote: z.string().nullable(),
      })
      .strict(),
    explanation: z.string().min(1),
    evidenceIds: z.array(NonEmptyIdSchema).min(1),
    timeline: z.array(CommonIncidentTimelineStepSchema).min(1),
    revision: z.number().int().positive().optional(),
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

    if (val.signalSource === 'synthetic-replay') {
      if (!val.isSynthetic) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['isSynthetic'],
          message: "Entries with signalSource 'synthetic-replay' must have isSynthetic=true",
        });
      }
      if (val.status === 'awaiting-approval') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['status'],
          message: "Replay comparison entries ('synthetic-replay') cannot hold status 'awaiting-approval'",
        });
      }
      if (val.pendingDecision.action !== null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['pendingDecision', 'action'],
          message: "Replay comparison entries ('synthetic-replay') cannot have an actionable pendingDecision.action",
        });
      }
    }

    const expectedOrigin = val.isSynthetic ? 'synthetic' : 'real';
    if (val.dataOrigin !== expectedOrigin) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['dataOrigin'],
        message: `dataOrigin '${val.dataOrigin}' must match isSynthetic=${String(val.isSynthetic)} ('${expectedOrigin}')`,
      });
    }

    const expectedApprovalClass =
      val.pendingDecision.action !== null
        ? val.isSynthetic
          ? 'simulated-approval'
          : 'live-approval'
        : val.isSynthetic
          ? 'simulated-non-actionable'
          : 'live-non-actionable';
    if (val.pendingDecision.approvalClassification !== expectedApprovalClass) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['pendingDecision', 'approvalClassification'],
        message: `pendingDecision.approvalClassification '${val.pendingDecision.approvalClassification}' must match (isSynthetic=${String(val.isSynthetic)}, action=${String(val.pendingDecision.action)}) -> '${expectedApprovalClass}'`,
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
    reportOrigin: z.enum(['synthetic-fixture', 'mixed-real-and-synthetic', 'real-observations']),
    fundingForecastProvenance: z.enum(['none', 'real', 'synthetic']),
    items: z.array(CommonIncidentEntrySchema),
    ec2Inventory: z.array(Ec2InventoryItemSchema),
    evidence: z.array(EvidenceSchema),
    fundingForecast: ForecastSchema.nullable(),
    summary: z
      .object({
        totalIncidents: z.number().int().nonnegative(),
        realIncidentCount: z.number().int().nonnegative(),
        syntheticIncidentCount: z.number().int().nonnegative(),
        awaitingApprovalCount: z.number().int().nonnegative(),
        simulatedApprovalCount: z.number().int().nonnegative(),
        protectedPreservedCount: z.number().int().nonnegative(),
        insufficientEvidenceCount: z.number().int().nonnegative(),
        totalObservedHourlyBurnUsd: MoneySchema,
        totalModeledAvoidableSpendUsd: MoneySchema,
        avoidableSpendHorizonHours: DecimalStringSchema.optional(),
        replayComparisonCount: z.number().int().nonnegative().optional(),
      })
      .strict(),
  })
  .strict()
  .superRefine((val, ctx) => {
    const liveItems = val.items.filter((i) => i.signalSource !== 'synthetic-replay');
    const replayItems = val.items.filter((i) => i.signalSource === 'synthetic-replay');

    if (val.summary.totalIncidents !== liveItems.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['summary', 'totalIncidents'],
        message: `summary.totalIncidents (${val.summary.totalIncidents}) must equal live items count (${liveItems.length}, excluding replay comparisons)`,
      });
    }

    if (
      val.summary.replayComparisonCount !== undefined &&
      val.summary.replayComparisonCount !== replayItems.length
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['summary', 'replayComparisonCount'],
        message: `summary.replayComparisonCount (${val.summary.replayComparisonCount}) must equal replay comparison count (${replayItems.length})`,
      });
    }

    const awaitingCount = liveItems.filter((i) => i.status === 'awaiting-approval').length;
    if (val.summary.awaitingApprovalCount !== awaitingCount) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['summary', 'awaitingApprovalCount'],
        message: `summary.awaitingApprovalCount (${val.summary.awaitingApprovalCount}) must equal matching live items (${awaitingCount})`,
      });
    }

    const protectedCount = liveItems.filter((i) => i.status === 'protected-preserved').length;
    if (val.summary.protectedPreservedCount !== protectedCount) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['summary', 'protectedPreservedCount'],
        message: `summary.protectedPreservedCount (${val.summary.protectedPreservedCount}) must equal matching live items (${protectedCount})`,
      });
    }

    const insufficientCount = liveItems.filter((i) => i.status === 'insufficient-evidence').length;
    if (val.summary.insufficientEvidenceCount !== insufficientCount) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['summary', 'insufficientEvidenceCount'],
        message: `summary.insufficientEvidenceCount (${val.summary.insufficientEvidenceCount}) must equal matching live items (${insufficientCount})`,
      });
    }

    const realCount = liveItems.filter((i) => !i.isSynthetic).length;
    if (val.summary.realIncidentCount !== realCount) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['summary', 'realIncidentCount'],
        message: `summary.realIncidentCount (${val.summary.realIncidentCount}) must equal real non-replay items (${realCount})`,
      });
    }

    const syntheticCount = liveItems.filter((i) => i.isSynthetic).length;
    if (val.summary.syntheticIncidentCount !== syntheticCount) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['summary', 'syntheticIncidentCount'],
        message: `summary.syntheticIncidentCount (${val.summary.syntheticIncidentCount}) must equal synthetic non-replay items (${syntheticCount})`,
      });
    }

    const simulatedApprovalCount = liveItems.filter(
      (i) => i.status === 'awaiting-approval' && i.isSynthetic,
    ).length;
    if (val.summary.simulatedApprovalCount !== simulatedApprovalCount) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['summary', 'simulatedApprovalCount'],
        message: `summary.simulatedApprovalCount (${val.summary.simulatedApprovalCount}) must equal synthetic awaiting-approval items (${simulatedApprovalCount})`,
      });
    }

    const anySynthetic =
      val.items.some((i) => i.isSynthetic) || val.ec2Inventory.some((inv) => inv.isSynthetic);
    const anyReal =
      val.items.some((i) => !i.isSynthetic) || val.ec2Inventory.some((inv) => !inv.isSynthetic);
    const expectedReportOrigin =
      anySynthetic && anyReal
        ? 'mixed-real-and-synthetic'
        : anySynthetic ||
            (val.items.length === 0 &&
              val.ec2Inventory.length === 0 &&
              (val.fundingForecast === null ? val.isSynthetic : val.fundingForecast.isSynthetic))
          ? 'synthetic-fixture'
          : 'real-observations';
    if (val.reportOrigin !== expectedReportOrigin) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['reportOrigin'],
        message: `reportOrigin '${val.reportOrigin}' must match board contents ('${expectedReportOrigin}')`,
      });
    }

    const expectedForecastProvenance =
      val.fundingForecast === null
        ? 'none'
        : val.fundingForecast.isSynthetic
          ? 'synthetic'
          : 'real';
    if (val.fundingForecastProvenance !== expectedForecastProvenance) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['fundingForecastProvenance'],
        message: `fundingForecastProvenance '${val.fundingForecastProvenance}' must match attached fundingForecast ('${expectedForecastProvenance}')`,
      });
    }
    if (val.fundingForecast?.isSynthetic && !val.isSynthetic) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['isSynthetic'],
        message: 'Board must set isSynthetic=true whenever attached fundingForecast is synthetic',
      });
    }

    const evidenceById = new Map<string, Evidence>();
    for (let idx = 0; idx < val.evidence.length; idx++) {
      const ev = val.evidence[idx]!;
      const existing = evidenceById.get(ev.evidenceId);
      if (existing !== undefined && canonicalJson(existing) !== canonicalJson(ev)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['evidence', idx, 'evidenceId'],
          message: `Conflicting duplicate evidenceId '${ev.evidenceId}' in board.evidence`,
        });
      }
      evidenceById.set(ev.evidenceId, ev);
    }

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
        const referenced = evidenceById.get(evId);
        if (referenced === undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['items', idx, 'evidenceIds'],
            message: `Referenced evidenceId '${evId}' is missing from board.evidence`,
          });
        } else if (
          referenced.accountAlias !== item.accountAlias ||
          referenced.region !== item.region ||
          referenced.resourceId !== item.resourceId
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['items', idx, 'evidenceIds'],
            message: `Referenced evidence '${evId}' scope (${referenced.accountAlias}/${referenced.region}/${referenced.resourceId}) does not match entry scope (${item.accountAlias}/${item.region}/${item.resourceId})`,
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
