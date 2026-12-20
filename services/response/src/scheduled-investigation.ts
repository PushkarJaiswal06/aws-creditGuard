import {
  canonicalJson,
  ContractValidationError,
  IncidentRevisionRecordSchema,
  parseWithBoundary,
  parseWorkloadIntent,
  SCHEMA_VERSION_V1,
  UtcTimestampSchema,
  type Funding,
  type IncidentRevisionRecord,
  type PriceCatalog,
  type Proposal,
} from '@credit-guard/contracts';
import type { CloudWatchMetricsClient, LambdaConfigClient } from '@credit-guard/collectors';
import {
  evaluateReadOnlyLambdaIncident,
} from '@credit-guard/estimator';

export type ReadOnlyIncidentAssessment = Awaited<ReturnType<typeof evaluateReadOnlyLambdaIncident>>;
import {
  investigateIncidentWithBedrockFallback,
  type InvestigationResult,
} from '@credit-guard/investigator';
import type { AgentConfig } from '@strands-agents/sdk';
import { appendDurableAuditEntry, sha256Hex } from './audit-ledger.js';
import type { DynamoDbResponseStore } from './dynamodb-store.js';
import { collectLiveQueueSnapshot, type SqsQueueHealthClient } from './production-telemetry.js';
import {
  publishIncidentNotificationViaSns,
  type SnsPublishClient,
} from './policy-and-notifications.js';

export interface StepFunctionsExecutionStarter {
  startExecution(input: {
    readonly stateMachineArn: string;
    readonly name: string;
    readonly input: string;
  }): Promise<{ readonly executionArn: string }>;
  /**
   * Optional read-back check invoked on `ExecutionAlreadyExists` to verify the
   * recovered execution carries the exact intended proposal digest, incidentId, and revision.
   */
  describeExecutionInput?(input: {
    readonly executionArn: string;
  }): Promise<string | null>;
}

export class ExecutionIdentityMismatchError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'ExecutionIdentityMismatchError';
  }
}

export interface ScheduledScopedInvestigationParams {
  readonly store: DynamoDbResponseStore;
  readonly metricsClient: CloudWatchMetricsClient;
  readonly lambdaConfigClient: LambdaConfigClient;
  readonly accountAlias: string;
  readonly expectedAwsAccountId: string;
  readonly region: string;
  readonly resourceId: string;
  readonly functionName: string;
  readonly funding?: Funding;
  readonly priceCatalog?: PriceCatalog;
  readonly priceVersion?: string;
  readonly queryWindow: { readonly startUtc: string; readonly endUtc: string };
  readonly forecastHorizon: { readonly startUtc: string; readonly endUtc: string };
  readonly periodSeconds?: number;
  readonly proposalHorizonHours?: number;
  readonly maxObservationAgeSeconds?: number;
  readonly dryRun?: boolean;
  readonly serviceClock: () => string;
  readonly bedrockEnabled?: boolean;
  readonly bedrockModelId?: string;
  readonly model?: NonNullable<AgentConfig['model']>;
  readonly timeoutMs?: number;
  readonly forceWake?: boolean;
  readonly leaseOwner?: string;
  readonly leaseTtlSeconds?: number;
  readonly executionStarter?: StepFunctionsExecutionStarter;
  readonly stateMachineArn?: string;
  /** Live SQS queue-health collection for SQS-triggered targets. */
  readonly queueTelemetry?: {
    readonly sqsClient: SqsQueueHealthClient;
    readonly queueUrlResolver: (queueName: string) => string | null;
  };
  readonly notification?: {
    readonly snsClient: SnsPublishClient;
    readonly topicArn: string;
    readonly approvalApiUrl: string;
    readonly dashboardBaseUrl?: string;
  };
}

export interface ScheduledScopedInvestigationResult {
  readonly assessment: ReadOnlyIncidentAssessment;
  readonly revision: IncidentRevisionRecord;
  readonly deduped: boolean;
  readonly wokeInvestigator: boolean;
  readonly investigation: InvestigationResult | null;
  readonly executionId?: string | null;
  readonly executionStarted?: boolean;
  readonly notificationMessageId?: string | null;
}

/**
 * Computes a deterministic signature for an incident revision so repeated scheduled
 * CloudWatch sweeps with unchanged status, evidence IDs, and proposal do not wake
 * the investigator or write duplicate revisions.
 */
export function computeIncidentRevisionSignature(params: {
  readonly status: string;
  readonly evidence: readonly {
    readonly kind: string;
    readonly measuredValue: number | string;
    readonly unit: string;
    readonly freshness: { readonly status: string };
  }[];
  readonly proposalAction: string | null;
  readonly proposalConcurrency: number | null;
}): string {
  const evidenceSummary = [...params.evidence]
    .map((e) => `${e.kind}:${e.measuredValue}:${e.unit}:${e.freshness.status}`)
    .sort();
  return sha256Hex(
    canonicalJson({
      status: params.status,
      evidenceSummary,
      proposalAction: params.proposalAction,
      proposalConcurrency: params.proposalConcurrency,
    }),
  );
}

/**
 * FR-05 / FR-10 / FR-11:
 * Runs a scheduled, scoped, read-only CloudWatch + Lambda collector sweep,
 * persists a conditional durable incident revision in DynamoDB only when the
 * actionable state changes (deduping identical wakes), and wakes the Strands
 * Bedrock investigator with explicit deterministic fallback.
 */
export async function runScheduledScopedInvestigation(
  params: ScheduledScopedInvestigationParams,
): Promise<ScheduledScopedInvestigationResult> {
  const nowUtc = parseWithBoundary('nowUtc', UtcTimestampSchema, params.serviceClock());

  // Drain any previously stranded PENDING / RETRY_PENDING notifications independent of signature changes!
  if (params.notification && params.store.listPendingInvestigationNotifications) {
    const pendingNotifs = await params.store.listPendingInvestigationNotifications();
    for (const pending of pendingNotifs) {
      const pendingRev = await params.store.getLatestIncidentRevision(pending.incidentId);
      const revIncident = pendingRev?.incident;
      if (!revIncident) {
        continue;
      }
      const prop = pendingRev?.revision === pending.revision ? pendingRev.proposal : null;
      try {
        const retried = await publishIncidentNotificationViaSns({
          snsClient: params.notification.snsClient,
          topicArn: params.notification.topicArn,
          incident: revIncident,
          proposal: prop,
          approvalApiUrl: params.notification.approvalApiUrl,
          dashboardBaseUrl: params.notification.dashboardBaseUrl,
        });
        if (params.store.updateExecutionHandoffNotification) {
          await params.store.updateExecutionHandoffNotification({
            incidentId: pending.incidentId,
            revision: pending.revision,
            notificationStatus: 'SENT',
            notificationMessageId: retried.messageId,
            notificationLastError: null,
            updatedAtUtc: nowUtc,
          });
        }
      } catch (err) {
        if (params.store.updateExecutionHandoffNotification) {
          await params.store
            .updateExecutionHandoffNotification({
              incidentId: pending.incidentId,
              revision: pending.revision,
              notificationStatus: 'RETRY_PENDING',
              notificationMessageId: null,
              notificationLastError: (err instanceof Error ? err.message : String(err)).slice(0, 240),
              updatedAtUtc: nowUtc,
            })
            .catch(() => undefined);
        }
      }
    }
  }

  const intent = await params.store.getTrustedWorkloadIntent(
    params.accountAlias,
    params.region,
    params.resourceId,
  );
  if (!intent) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'TrustedIntentMissing',
      `Trusted WorkloadIntent missing for ${params.accountAlias}/${params.region}/${params.resourceId}`,
      [{ path: 'resourceId', message: 'Trusted WorkloadIntent required for scheduled collection' }],
    );
  }

  const catalog =
    params.priceCatalog ??
    (params.priceVersion ? await params.store.getTrustedPriceCatalog(params.priceVersion) : null);
  if (!catalog) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'TrustedPriceCatalogMissing',
      'Trusted PriceCatalog is required for scheduled collection',
      [{ path: 'priceCatalog', message: 'Trusted PriceCatalog required' }],
    );
  }

  const funding =
    params.funding ?? (await params.store.getTrustedFundingSnapshot(params.accountAlias));
  if (!funding) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'TrustedFundingMissing',
      `Trusted live Funding snapshot missing for '${params.accountAlias}'`,
      [{ path: 'funding', message: 'Trusted Funding snapshot required' }],
    );
  }

  // The detector refuses SQS-triggered proposals without fresh queue health.
  // Replace the bootstrapped queue snapshot with a live read when possible;
  // on any gap keep the stored snapshot so its staleness stays visible.
  let effectiveIntent = intent;
  const queueName = intent.triggerType === 'sqs' ? intent.queueSnapshot?.queueName ?? null : null;
  if (queueName && params.queueTelemetry) {
    const queueUrl = params.queueTelemetry.queueUrlResolver(queueName);
    if (queueUrl) {
      try {
        const live = await collectLiveQueueSnapshot({
          sqsClient: params.queueTelemetry.sqsClient,
          metricsClient: params.metricsClient,
          queueUrl,
          queueName,
          arrivalWindow: params.queryWindow,
          nowUtc,
          maxAgeSeconds: intent.queueSnapshot?.maxAgeSeconds ?? 300,
        });
        if (live.snapshot) {
          effectiveIntent = parseWorkloadIntent({ ...intent, queueSnapshot: live.snapshot });
        }
      } catch {
        effectiveIntent = intent;
      }
    }
  }

  const assessment = await evaluateReadOnlyLambdaIncident({
    intent: effectiveIntent,
    funding,
    catalog,
    cloudWatchClient: params.metricsClient,
    lambdaConfigClient: params.lambdaConfigClient,
    functionName: params.functionName,
    queryWindow: params.queryWindow,
    forecastHorizon: params.forecastHorizon,
    collectedAtUtc: nowUtc,
    referenceUtc: nowUtc,
    periodSeconds: params.periodSeconds,
    proposalHorizonHours: params.proposalHorizonHours,
    maxObservationAgeSeconds: params.maxObservationAgeSeconds,
    evaluateDryRunPolicy: true,
    dryRun: params.dryRun ?? true,
    isSynthetic: false,
    expectedAwsAccountId: params.expectedAwsAccountId,
  });

  // One open proposal per resource: a sustained spike spans several sweeps (each
  // bucket is a new incident). While an earlier proposal for this resource still
  // awaits a decision and has not expired, do not raise or email another one.
  if (assessment.proposal && params.store.listLatestIncidentRevisions) {
    const nowMs = Date.parse(nowUtc);
    const open = (
      await params.store.listLatestIncidentRevisions({
        accountAlias: params.accountAlias,
        region: params.region,
        resourceId: params.resourceId,
        limit: 10,
      })
    ).find(
      (r) =>
        r.incidentId !== assessment.incident.incidentId &&
        r.status === 'awaiting-approval' &&
        r.proposal !== null &&
        Date.parse(r.proposal.expiresAtUtc) > nowMs,
    );
    if (open) {
      return {
        assessment,
        revision: open,
        deduped: true,
        wokeInvestigator: false,
        investigation: null,
        executionId: null,
        executionStarted: false,
        notificationMessageId: null,
      };
    }
  }

  // A quiet sweep (no Lambda usage at all in the evaluated bucket, nothing proposed)
  // is not an incident. Keep the resource's last real incident current instead of
  // writing an empty "insufficient evidence" revision every five minutes.
  if (
    !assessment.proposal &&
    assessment.sourceTimestamps.firstUsageBucketStartUtc === null &&
    params.store.listLatestIncidentRevisions
  ) {
    const [last] = await params.store.listLatestIncidentRevisions({
      accountAlias: params.accountAlias,
      region: params.region,
      resourceId: params.resourceId,
      limit: 1,
    });
    if (last && last.incidentId !== assessment.incident.incidentId) {
      return {
        assessment,
        revision: last,
        deduped: true,
        wokeInvestigator: false,
        investigation: null,
        executionId: null,
        executionStarted: false,
        notificationMessageId: null,
      };
    }
  }

  const latest = await params.store.getLatestIncidentRevision(assessment.incident.incidentId);
  const currentSignature = computeIncidentRevisionSignature({
    status: assessment.incident.status,
    evidence: assessment.evidence,
    proposalAction: assessment.proposal?.action ?? null,
    proposalConcurrency: assessment.proposal?.parameters.reservedConcurrentExecutions ?? null,
  });

  let targetRevision = latest;
  let isRecoveredWake = false;

  const existingHandoffForLatest =
    latest && params.store.getExecutionHandoff
      ? await params.store.getExecutionHandoff(latest.incidentId, latest.revision)
      : null;

  if (latest && !params.forceWake) {
    const latestSignature = computeIncidentRevisionSignature({
      status: latest.status,
      evidence: latest.evidence,
      proposalAction: latest.proposal?.action ?? null,
      proposalConcurrency: latest.proposal?.parameters.reservedConcurrentExecutions ?? null,
    });
    if (latestSignature === currentSignature) {
      const existingLease = await params.store.getInvestigationWakeLease(
        latest.incidentId,
        latest.revision,
      );
      const needsExecutionHandoff = Boolean(
        params.executionStarter &&
          params.stateMachineArn &&
          latest.proposal !== null &&
          latest.proposal.mode === 'ask' &&
          latest.status === 'awaiting-approval' &&
          intent.protectionStatus === 'opted-in' &&
          latest.evidence.length > 0 &&
          latest.evidence.every((e) => e.freshness.status === 'fresh') &&
          !existingHandoffForLatest,
      );
      const needsNotificationRetry = Boolean(
        params.notification &&
          existingHandoffForLatest &&
          existingHandoffForLatest.notificationStatus !== 'SENT',
      );
      if (existingLease?.status === 'COMPLETED' && !needsExecutionHandoff && !needsNotificationRetry) {
        return {
          assessment,
          revision: latest,
          deduped: true,
          wokeInvestigator: false,
          investigation: null,
          executionId: existingHandoffForLatest?.executionId ?? null,
          executionStarted: false,
          notificationMessageId: existingHandoffForLatest?.notificationMessageId ?? null,
        };
      }
      // Prior Lambda wrote revision but crashed before completing investigation or StartExecution handoff
      isRecoveredWake = true;
    }
  }

  if (!isRecoveredWake) {
    const nextRevision = IncidentRevisionRecordSchema.parse({
      schemaVersion: SCHEMA_VERSION_V1,
      incidentId: assessment.incident.incidentId,
      revision: (latest?.revision ?? 0) + 1,
      accountAlias: assessment.incident.accountAlias,
      region: assessment.incident.region,
      resourceId: assessment.incident.resourceId,
      service: 'aws-lambda',
      status: assessment.incident.status,
      provenance: 'aws-live',
      evidence: assessment.evidence,
      incident: assessment.incident,
      fundingForecast: assessment.forecast,
      proposal: assessment.proposal,
      outstandingQuestion:
        assessment.proposal
          ? `Awaiting approval decision on proposal '${assessment.proposal.proposalId}'`
          : assessment.incident.explanation,
      recordedAtUtc: nowUtc,
    });
    await params.store.putIncidentRevisionIfNext(nextRevision);
    targetRevision = nextRevision;
  }

  const existingLeaseAtStart = await params.store.getInvestigationWakeLease(
    targetRevision!.incidentId,
    targetRevision!.revision,
  );
  const alreadyCompletedLease = existingLeaseAtStart?.status === 'COMPLETED';
  const lease = alreadyCompletedLease
    ? existingLeaseAtStart
    : await params.store.acquireInvestigationWakeLease({
        incidentId: targetRevision!.incidentId,
        revision: targetRevision!.revision,
        leaseOwner: params.leaseOwner ?? `sched-worker-${nowUtc}`,
        nowUtc,
        leaseTtlSeconds: params.leaseTtlSeconds ?? 60,
      });
  if (!lease) {
    return {
      assessment,
      revision: targetRevision!,
      deduped: true,
      wokeInvestigator: false,
      investigation: null,
      executionId: existingHandoffForLatest?.executionId ?? null,
      executionStarted: false,
      notificationMessageId: existingHandoffForLatest?.notificationMessageId ?? null,
    };
  }

  const existingResult = await params.store.getInvestigationResult(
    targetRevision!.incidentId,
    targetRevision!.revision,
  );
  const wokeInvestigator = !existingResult;
  const investigation: InvestigationResult = existingResult
    ? {
        incidentId: existingResult.incidentId,
        source: existingResult.source,
        decision: existingResult.decision,
        evidenceIds: existingResult.evidenceIds,
        explanation: existingResult.explanation,
        proposalId: existingResult.proposalId,
        fallbackReason: existingResult.fallbackReason,
      }
    : await investigateIncidentWithBedrockFallback(
        {
          incident: assessment.incident,
          evidence: assessment.evidence,
          proposal: assessment.proposal as Proposal | null,
          referenceUtc: nowUtc,
        },
        {
          bedrockEnabled: params.bedrockEnabled,
          region: params.region,
          modelId: params.bedrockModelId,
          model: params.model,
          timeoutMs: params.timeoutMs,
        },
      );

  if (!existingResult) {
    await params.store.putInvestigationResultIfAbsent({
      schemaVersion: SCHEMA_VERSION_V1,
      pk: `INVESTIGATION#${targetRevision!.incidentId}`,
      sk: `REV#${String(targetRevision!.revision).padStart(8, '0')}`,
      incidentId: targetRevision!.incidentId,
      revision: targetRevision!.revision,
      accountAlias: targetRevision!.accountAlias,
      region: targetRevision!.region,
      resourceId: targetRevision!.resourceId,
      source: investigation.source,
      decision: investigation.decision,
      evidenceIds: [...investigation.evidenceIds],
      explanation: investigation.explanation,
      proposalId: investigation.proposalId,
      fallbackReason: investigation.fallbackReason,
      recordedAtUtc: nowUtc,
    });
    await appendDurableAuditEntry({
      store: params.store,
      correlationId: `sched-${targetRevision!.incidentId}-rev-${targetRevision!.revision}`,
      accountAlias: targetRevision!.accountAlias,
      region: targetRevision!.region,
      resourceId: targetRevision!.resourceId,
      actorOrPolicyRef:
        investigation.source === 'strands' ? 'strands-bedrock-investigator' : 'deterministic-fallback',
      phase: 'verification',
      operationKey: `investigate-${targetRevision!.incidentId}-r${targetRevision!.revision}`,
      proposalDigest: targetRevision!.proposal?.proposalDigest ?? '0'.repeat(64),
      outcome: 'investigation-recorded',
      verificationState: 'not-attempted',
      reason: `Investigation (${investigation.source}${investigation.fallbackReason ? `, fallback=${investigation.fallbackReason}` : ''}${isRecoveredWake ? ', recovered-wake' : ''}): ${investigation.decision}`,
      recordedAtUtc: nowUtc,
    });
  }

  if (!alreadyCompletedLease) {
    await params.store.completeInvestigationWakeLease({
      incidentId: targetRevision!.incidentId,
      revision: targetRevision!.revision,
      expectedVersion: lease.version,
      completedAtUtc: nowUtc,
      investigationSource: investigation.source,
      fallbackReason: investigation.fallbackReason,
    });
  }

  // Finding 1: Durable, deduplicated handoff from an eligible revision to Step Functions Standard.
  // Model output remains strictly advisory; eligibility derives solely from detector + trusted intent + freshness.
  let executionId: string | null = null;
  let executionStarted = false;
  let notificationMessageId: string | null = null;
  const eligibleProposal = targetRevision!.proposal;
  const canStartWorkflow = Boolean(
    eligibleProposal !== null &&
      eligibleProposal.mode === 'ask' &&
      targetRevision!.status === 'awaiting-approval' &&
      intent.protectionStatus === 'opted-in' &&
      targetRevision!.evidence.length > 0 &&
      targetRevision!.evidence.every((e) => e.freshness.status === 'fresh'),
  );

  if (canStartWorkflow && eligibleProposal && params.executionStarter && params.stateMachineArn) {
    let handoff = params.store.getExecutionHandoff
      ? await params.store.getExecutionHandoff(targetRevision!.incidentId, targetRevision!.revision)
      : null;
    if (handoff) {
      executionId = handoff.executionId;
      notificationMessageId = handoff.notificationMessageId ?? null;
    } else {
      executionId = `cg-s02-${sha256Hex(`${eligibleProposal.accountAlias}:${eligibleProposal.resourceId}:${eligibleProposal.proposalDigest}`).slice(0, 32)}`;
      const intendedInputObj = {
        proposal: eligibleProposal,
        incidentId: targetRevision!.incidentId,
        revision: targetRevision!.revision,
        investigationSource: investigation.source,
        fallbackReason: investigation.fallbackReason,
      };
      const intendedInput = JSON.stringify(intendedInputObj);
      const inputDigest = sha256Hex(canonicalJson(intendedInputObj));
      let executionArn = `${params.stateMachineArn.replace(':stateMachine:', ':execution:')}:${executionId}`;
      try {
        const started = await params.executionStarter.startExecution({
          stateMachineArn: params.stateMachineArn,
          name: executionId,
          input: intendedInput,
        });
        executionArn = started.executionArn;
        executionStarted = true;
      } catch (err) {
        const errName = err instanceof Error ? err.name : '';
        if (errName !== 'ExecutionAlreadyExists') {
          throw err;
        }
        // Verify recovered execution matches FULL canonical input digest before accepting ExecutionAlreadyExists!
        if (params.executionStarter.describeExecutionInput) {
          const actualInput = await params.executionStarter.describeExecutionInput({ executionArn });
          if (!actualInput) {
            throw new ExecutionIdentityMismatchError(
              `Execution '${executionArn}' already exists but its input could not be read back for verification.`,
            );
          }
          let parsedActual: unknown;
          try {
            parsedActual = JSON.parse(actualInput);
          } catch {
            throw new ExecutionIdentityMismatchError(
              `Execution '${executionArn}' already exists with unparseable input.`,
            );
          }
          const actualDigest = sha256Hex(canonicalJson(parsedActual));
          if (actualDigest !== inputDigest) {
            throw new ExecutionIdentityMismatchError(
              `Execution '${executionArn}' already exists with canonical input digest mismatch.`,
            );
          }
        }
        executionStarted = false;
      }

      // Persist durable handoff BEFORE dispatching notification. Never swallow persistence errors!
      handoff = {
        incidentId: targetRevision!.incidentId,
        revision: targetRevision!.revision,
        executionId,
        proposalDigest: eligibleProposal.proposalDigest,
        inputDigest,
        executionArn,
        startedAtUtc: nowUtc,
        notificationStatus: params.notification ? 'PENDING' : 'SENT',
        notificationMessageId: null,
        notificationLastError: null,
        notificationUpdatedAtUtc: nowUtc,
      };
      if (params.store.putExecutionHandoffIfAbsent) {
        await params.store.putExecutionHandoffIfAbsent(handoff);
      }
    }

    // Separate, independently retryable notification delivery after handoff is durably saved.
    if (params.notification && handoff.notificationStatus !== 'SENT') {
      try {
        const notified = await publishIncidentNotificationViaSns({
          snsClient: params.notification.snsClient,
          topicArn: params.notification.topicArn,
          incident: assessment.incident,
          proposal: eligibleProposal,
          approvalApiUrl: params.notification.approvalApiUrl,
          dashboardBaseUrl: params.notification.dashboardBaseUrl,
        });
        notificationMessageId = notified.messageId;
        if (params.store.updateExecutionHandoffNotification) {
          await params.store.updateExecutionHandoffNotification({
            incidentId: targetRevision!.incidentId,
            revision: targetRevision!.revision,
            notificationStatus: 'SENT',
            notificationMessageId: notified.messageId,
            notificationLastError: null,
            updatedAtUtc: nowUtc,
          });
        }
      } catch (err) {
        notificationMessageId = null;
        if (params.store.updateExecutionHandoffNotification) {
          await params.store
            .updateExecutionHandoffNotification({
              incidentId: targetRevision!.incidentId,
              revision: targetRevision!.revision,
              notificationStatus: 'RETRY_PENDING',
              notificationMessageId: null,
              notificationLastError: (err instanceof Error ? err.message : String(err)).slice(0, 240),
              updatedAtUtc: nowUtc,
            })
            .catch(() => undefined);
        }
      }
    }
  }

  return {
    assessment,
    revision: targetRevision!,
    deduped: false,
    wokeInvestigator,
    investigation,
    executionId,
    executionStarted,
    notificationMessageId,
  };
}
