import {
  parseProposal,
  parseWithBoundary,
  SCHEMA_VERSION_V1,
  StepFunctionsExecutionSnapshotSchema,
  UtcTimestampSchema,
  type ApprovalSubmission,
  type DurableActionResult,
  type FollowUpQueueSample,
  type FollowUpTelemetrySample,
  type FollowUpVerificationResult,
  type Proposal,
  type StepFunctionsExecutionSnapshot,
  type StepFunctionsStateName,
  type UndoRequest,
} from '@credit-guard/contracts';
import { sha256Hex } from './audit-ledger.js';
import {
  buildTargetKey,
  ConditionalCheckFailedError,
  GENESIS_AUDIT_DIGEST,
  type DynamoDbResponseStore,
} from './dynamodb-store.js';
import {
  consumeSingleUseApproval,
  executeAuthorizedProposal,
  executeVerifiedUndo,
  initializePendingApproval,
  recoverAmbiguousOperation,
  verifyPostActionAndBacklog,
  verifyPostUndoRecovery,
} from './executor.js';
import type { LambdaConcurrencyControlClient } from './lambda-concurrency-client.js';

export interface StepFunctionsAslDefinition {
  readonly Comment: string;
  readonly StartAt: StepFunctionsStateName;
  readonly States: Record<string, unknown>;
}

/**
 * Generates an Amazon States Language (ASL) Step Functions Standard definition
 * describing the S02 approval wait (waitForTaskToken), single-use consume & lock,
 * Cedar pre-check, idempotent executor, ambiguous-write read-back recovery for
 * both cap and undo, follow-up verification, and explicit undo.
 */
export function buildS02ApprovalStateMachineDefinition(params: {
  readonly initCallbackArn?: string;
  readonly consumeApprovalArn: string;
  readonly executeActionArn: string;
  readonly recoverAmbiguousArn: string;
  readonly verifyFollowUpArn: string;
  readonly undoActionArn: string;
  readonly approvalTopicArn?: string;
}): StepFunctionsAslDefinition {
  const initFnArn = params.initCallbackArn ?? params.consumeApprovalArn;
  return {
    Comment:
      'Credit Guard S02 Step Functions Standard workflow: waitForTaskToken approval/undo callback registration, Cedar pre-check, single-use execution, read-back recovery, settled-window backlog verification, and post-undo work verification.',
    StartAt: 'WaitForApprovalCallback',
    States: {
      WaitForApprovalCallback: {
        Type: 'Task',
        Resource: 'arn:aws:states:::lambda:invoke.waitForTaskToken',
        TimeoutSeconds: 3600,
        Parameters: {
          FunctionName: initFnArn,
          Payload: {
            phase: 'execute',
            'executionId.$': '$$.Execution.Id',
            'taskToken.$': '$$.Task.Token',
            'proposal.$': '$.proposal',
            notificationTopicArn: params.approvalTopicArn ?? 'local-offline-callback',
          },
        },
        ResultPath: '$.approvalCallback',
        Catch: [
          {
            ErrorEquals: ['States.Timeout', 'ApprovalDeclined', 'ApprovalExpired'],
            ResultPath: '$.callbackError',
            Next: 'DeniedOrExpired',
          },
        ],
        Next: 'ConsumeApprovalAndLock',
      },
      ConsumeApprovalAndLock: {
        Type: 'Task',
        Resource: params.consumeApprovalArn,
        Parameters: {
          'executionId.$': '$$.Execution.Id',
          'proposal.$': '$.proposal',
          'operationKey.$': '$.approvalCallback.operationKey',
          'actorOrPolicyRef.$': '$.approvalCallback.actorOrPolicyRef',
        },
        ResultPath: '$.consumeResult',
        Catch: [
          {
            ErrorEquals: ['States.ALL'],
            ResultPath: '$.consumeError',
            Next: 'DeniedOrExpired',
          },
        ],
        Next: 'EvaluateCedarAndPreCheck',
      },
      EvaluateCedarAndPreCheck: {
        Type: 'Choice',
        Choices: [
          {
            Variable: '$.consumeResult.preCheckOutcome',
            StringEquals: 'PERMIT',
            Next: 'ExecuteCatalogAction',
          },
          {
            Variable: '$.consumeResult.preCheckOutcome',
            StringEquals: 'HOLD',
            Next: 'HeldForHumanReview',
          },
        ],
        Default: 'DeniedOrExpired',
      },
      ExecuteCatalogAction: {
        Type: 'Task',
        Resource: params.executeActionArn,
        Parameters: {
          'executionId.$': '$$.Execution.Id',
          'proposal.$': '$.proposal',
          'operationKey.$': '$.consumeResult.operationKey',
          'actorOrPolicyRef.$': '$.consumeResult.actorOrPolicyRef',
        },
        ResultPath: '$.executeResult',
        Catch: [
          {
            ErrorEquals: ['States.ALL'],
            ResultPath: '$.executeError',
            Next: 'RecoverAmbiguousAction',
          },
        ],
        Next: 'CheckExecuteOutcome',
      },
      CheckExecuteOutcome: {
        Type: 'Choice',
        Choices: [
          {
            Variable: '$.executeResult.verificationState',
            StringEquals: 'verified-applied',
            Next: 'WaitForSettledMetrics',
          },
          {
            Variable: '$.executeResult.verificationState',
            StringEquals: 'attempted-unverified',
            Next: 'RecoverAmbiguousAction',
          },
          {
            Variable: '$.executeResult.heldForReview',
            BooleanEquals: true,
            Next: 'HeldForHumanReview',
          },
        ],
        Default: 'DeniedOrExpired',
      },
      RecoverAmbiguousAction: {
        Type: 'Task',
        Resource: params.recoverAmbiguousArn,
        Parameters: {
          'executionId.$': '$$.Execution.Id',
          'operationKey.$': '$.consumeResult.operationKey',
          'actorOrPolicyRef.$': '$.consumeResult.actorOrPolicyRef',
        },
        ResultPath: '$.executeResult',
        Next: 'VerifyRecoveryOutcome',
      },
      VerifyRecoveryOutcome: {
        Type: 'Choice',
        Choices: [
          {
            Variable: '$.executeResult.verificationState',
            StringEquals: 'verified-applied',
            Next: 'WaitForSettledMetrics',
          },
          {
            Variable: '$.executeResult.verificationState',
            StringEquals: 'verified-not-applied',
            Next: 'DeniedOrExpired',
          },
        ],
        Default: 'HeldForHumanReview',
      },
      WaitForSettledMetrics: {
        Type: 'Wait',
        Seconds: 300,
        Next: 'VerifyPostActionAndBacklog',
      },
      VerifyPostActionAndBacklog: {
        Type: 'Task',
        Resource: params.verifyFollowUpArn,
        Parameters: {
          phase: 'post-cap',
          'executionId.$': '$$.Execution.Id',
          'incidentId.$': '$.proposal.incidentId',
          'operationKey.$': '$.executeResult.operationKey',
          'actorOrPolicyRef.$': '$.consumeResult.actorOrPolicyRef',
        },
        ResultPath: '$.followUpVerification',
        Next: 'EvaluatePostCapVerification',
      },
      EvaluatePostCapVerification: {
        Type: 'Choice',
        Choices: [
          {
            Variable: '$.followUpVerification.incidentOutcomeStatus',
            StringEquals: 'conflict-preserved',
            Next: 'HeldForHumanReview',
          },
          {
            Variable: '$.followUpVerification.incidentOutcomeStatus',
            StringEquals: 'open-action-held',
            Next: 'HeldForHumanReview',
          },
        ],
        Default: 'AwaitingExplicitUndo',
      },
      AwaitingExplicitUndo: {
        Type: 'Task',
        Resource: 'arn:aws:states:::lambda:invoke.waitForTaskToken',
        TimeoutSeconds: 86400,
        Parameters: {
          FunctionName: initFnArn,
          Payload: {
            phase: 'undo',
            'executionId.$': '$$.Execution.Id',
            'taskToken.$': '$$.Task.Token',
            'proposal.$': '$.proposal',
            'originalOperationKey.$': '$.executeResult.operationKey',
          },
        },
        ResultPath: '$.undoCallback',
        Catch: [
          {
            ErrorEquals: ['States.Timeout', 'UndoDeclined', 'UndoExpired'],
            ResultPath: '$.undoCallbackError',
            Next: 'DeniedOrExpired',
          },
        ],
        Next: 'VerifyUndoConflictAndPreCheck',
      },
      VerifyUndoConflictAndPreCheck: {
        Type: 'Choice',
        Choices: [
          {
            Variable: '$.undoCallback.undoAuthorized',
            BooleanEquals: true,
            Next: 'ExecuteUndoAction',
          },
        ],
        Default: 'DeniedOrExpired',
      },
      ExecuteUndoAction: {
        Type: 'Task',
        Resource: params.undoActionArn,
        Parameters: {
          'executionId.$': '$$.Execution.Id',
          'undoRequest.$': '$.undoCallback.undoRequest',
        },
        ResultPath: '$.undoResult',
        Catch: [
          {
            ErrorEquals: ['States.ALL'],
            ResultPath: '$.undoError',
            Next: 'RecoverAmbiguousUndo',
          },
        ],
        Next: 'VerifyUndoReadBack',
      },
      RecoverAmbiguousUndo: {
        Type: 'Task',
        Resource: params.recoverAmbiguousArn,
        Parameters: {
          'executionId.$': '$$.Execution.Id',
          'operationKey.$': '$.undoResult.operationKey',
          'actorOrPolicyRef.$': '$.undoCallback.undoRequest.actor.actorId',
        },
        ResultPath: '$.undoResult',
        Next: 'VerifyUndoReadBack',
      },
      VerifyUndoReadBack: {
        Type: 'Choice',
        Choices: [
          {
            Variable: '$.undoResult.verificationState',
            StringEquals: 'verified-applied',
            Next: 'WaitForSettledPostUndoWork',
          },
          {
            Variable: '$.undoResult.verificationState',
            StringEquals: 'verified-not-applied',
            Next: 'DeniedOrExpired',
          },
        ],
        Default: 'HeldForHumanReview',
      },
      WaitForSettledPostUndoWork: {
        Type: 'Wait',
        Seconds: 180,
        Next: 'VerifyPostUndoWork',
      },
      VerifyPostUndoWork: {
        Type: 'Task',
        Resource: params.verifyFollowUpArn,
        Parameters: {
          phase: 'post-undo',
          'executionId.$': '$$.Execution.Id',
          'incidentId.$': '$.proposal.incidentId',
          'operationKey.$': '$.undoResult.operationKey',
          'actorOrPolicyRef.$': '$.undoCallback.undoRequest.actor.actorId',
        },
        ResultPath: '$.postUndoVerification',
        Next: 'EvaluatePostUndoVerification',
      },
      EvaluatePostUndoVerification: {
        Type: 'Choice',
        Choices: [
          {
            Variable: '$.postUndoVerification.incidentOutcomeStatus',
            StringEquals: 'recovered',
            Next: 'Completed',
          },
        ],
        Default: 'HeldForHumanReview',
      },
      Completed: {
        Type: 'Succeed',
      },
      HeldForHumanReview: {
        Type: 'Fail',
        Error: 'ActionHeldDueToUncertainState',
        Cause: 'Target mutations stopped because AWS post-state or post-undo work could not be confirmed.',
      },
      DeniedOrExpired: {
        Type: 'Succeed',
      },
    },
  };
}

export class InvestigatorBoundaryViolationError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'InvestigatorBoundaryViolationError';
  }
}

/**
 * Enforces the architecture invariant that the Strands/deterministic investigator
 * remains strictly read-only and may only emit a validated Ask-mode Proposal.
 */
export function prepareInvestigatorProposalForWorkflow(rawProposal: unknown): Proposal {
  if (
    typeof rawProposal === 'object' &&
    rawProposal !== null &&
    'mode' in rawProposal &&
    (rawProposal as { readonly mode?: unknown }).mode !== 'ask'
  ) {
    throw new InvestigatorBoundaryViolationError(
      'Investigator may only emit Ask-mode proposals; autonomous execution requires separate policy.',
    );
  }
  return parseProposal(rawProposal);
}

/**
 * Simulated offline Step Functions Standard durable workflow runner backed by conditional
 * DynamoDB state transitions, private callback token digests, and outbox delivery acks.
 */
export class S02StepFunctionsWorkflowRunner {
  private readonly store: DynamoDbResponseStore;

  public constructor(store: DynamoDbResponseStore) {
    this.store = store;
  }

  private async latestAuditHead(): Promise<{
    readonly sequence: number;
    readonly digest: string;
  }> {
    const entries = await this.store.listAuditEntries();
    const head = entries[entries.length - 1];
    return {
      sequence: head ? head.sequence : 0,
      digest: head ? head.entryDigest : GENESIS_AUDIT_DIGEST,
    };
  }

  public async startApprovalWait(params: {
    readonly executionId: string;
    readonly proposal: Proposal;
    readonly taskToken?: string;
    readonly startedAtUtc: string;
  }): Promise<StepFunctionsExecutionSnapshot> {
    const proposal = prepareInvestigatorProposalForWorkflow(params.proposal);
    const startedAtUtc = parseWithBoundary('startedAtUtc', UtcTimestampSchema, params.startedAtUtc);
    const targetKey = buildTargetKey({
      accountAlias: proposal.accountAlias,
      region: proposal.region,
      service: proposal.service,
      resourceId: proposal.resourceId,
    });

    const rawTaskToken = params.taskToken ?? `tok-${params.executionId}`;
    const taskTokenDigest = sha256Hex(rawTaskToken);
    await this.store.putPrivateCallbackTokenDigest(params.executionId, taskTokenDigest);
    await initializePendingApproval({
      store: this.store,
      proposal,
      executionId: params.executionId,
    });
    const auditHead = await this.latestAuditHead();

    const snapshot = StepFunctionsExecutionSnapshotSchema.parse({
      schemaVersion: SCHEMA_VERSION_V1,
      version: 1,
      executionId: params.executionId,
      stateMachineType: 'STANDARD',
      currentState: 'WaitForApprovalCallback',
      incidentId: proposal.incidentId,
      proposalId: proposal.proposalId,
      proposalDigest: proposal.proposalDigest,
      targetKey,
      taskTokenDigest,
      executeOperationKey: null,
      undoOperationKey: null,
      lastActionResult: null,
      lastFollowUpVerification: null,
      auditSequenceHead: auditHead.sequence,
      auditCheckpointDigest: auditHead.digest,
      transitionHistory: [
        {
          fromState: 'WaitForApprovalCallback',
          toState: 'WaitForApprovalCallback',
          atUtc: startedAtUtc,
          note: 'Step Functions Standard execution started; private callback token stored in vault.',
        },
      ],
      updatedAtUtc: startedAtUtc,
    });

    await this.store.saveExecutionSnapshotIfVersion(snapshot, null);
    return snapshot;
  }

  public async deliverApprovalAndRun(params: {
    readonly executionId: string;
    readonly proposal: Proposal;
    readonly submission: ApprovalSubmission;
    readonly lambdaClient: LambdaConcurrencyControlClient;
    readonly executeAtUtc: string;
    readonly trustedClock?: () => string;
    readonly authorizationMode?: 'human-approval' | 'standing-policy-automation';
    readonly standingPolicyId?: string | null;
    readonly simulateCrashBeforeOutboxAck?: boolean;
    readonly untrustedCommandOverride?: {
      readonly rawApiName?: string;
      readonly reservedConcurrentExecutions?: number;
      readonly targetResourceId?: string;
    };
  }): Promise<{
    readonly snapshot: StepFunctionsExecutionSnapshot;
    readonly actionResult: DurableActionResult | null;
    readonly duplicatePreserved: boolean;
    readonly callbackAccepted: boolean;
  }> {
    const existing = await this.store.getExecutionSnapshot(params.executionId);
    if (!existing) {
      throw new Error(`Execution '${params.executionId}' not found`);
    }
    const executeAtUtc = parseWithBoundary(
      'executeAtUtc',
      UtcTimestampSchema,
      params.trustedClock?.() ?? new Date().toISOString(),
    );

    // Prevent cross-execution / cross-proposal substitutions
    if (
      existing.proposalId !== params.proposal.proposalId ||
      existing.proposalDigest !== params.proposal.proposalDigest ||
      (params.submission.executionId !== undefined &&
        params.submission.executionId !== params.executionId)
    ) {
      return {
        snapshot: existing,
        actionResult: existing.lastActionResult,
        duplicatePreserved: false,
        callbackAccepted: false,
      };
    }

    // Preserve already-advanced workflow state cleanly on duplicate / replayed callbacks!
    if (existing.currentState !== 'WaitForApprovalCallback') {
      return {
        snapshot: existing,
        actionResult: existing.lastActionResult,
        duplicatePreserved: true,
        callbackAccepted: false,
      };
    }

    // Verify private callback token BEFORE consuming approval or transitioning state
    const providedTokenDigest = params.submission.taskToken
      ? sha256Hex(params.submission.taskToken)
      : null;
    const tokenValid =
      providedTokenDigest !== null &&
      existing.taskTokenDigest === providedTokenDigest &&
      (await this.store.verifyPrivateCallbackTokenDigest(params.executionId, providedTokenDigest));
    if (!tokenValid) {
      return {
        snapshot: existing,
        actionResult: existing.lastActionResult,
        duplicatePreserved: false,
        callbackAccepted: false,
      };
    }

    // Claim conditional transition lock on execution snapshot FIRST (prevents simultaneous workers)
    const lockStepSnapshot = StepFunctionsExecutionSnapshotSchema.parse({
      ...existing,
      version: existing.version + 1,
      currentState: 'ConsumeApprovalAndLock',
      transitionHistory: [
        ...existing.transitionHistory,
        {
          fromState: 'WaitForApprovalCallback',
          toState: 'ConsumeApprovalAndLock',
          atUtc: executeAtUtc,
          note: 'Authenticated callback token verified; conditionally advancing workflow.',
        },
      ],
      updatedAtUtc: executeAtUtc,
    });

    try {
      await this.store.saveExecutionSnapshotIfVersion(lockStepSnapshot, existing.version);
    } catch (err) {
      if (err instanceof ConditionalCheckFailedError) {
        const latest = await this.store.getExecutionSnapshot(params.executionId);
        return {
          snapshot: latest ?? existing,
          actionResult: (latest ?? existing).lastActionResult,
          duplicatePreserved: true,
          callbackAccepted: false,
        };
      }
      throw err;
    }

    const outboxId = `outbox-${params.executionId}-${sha256Hex(`${params.submission.decidedAtUtc}`).slice(0, 6)}`;
    const approvalOutcome = await consumeSingleUseApproval({
      store: this.store,
      proposal: params.proposal,
      submission: params.submission,
      executionId: params.executionId,
      outboxId,
      trustedClock: params.trustedClock,
    });

    if (params.simulateCrashBeforeOutboxAck) {
      // Simulate worker interruption after approval + PENDING_CALLBACK outbox persisted,
      // BEFORE workflow finishes/acknowledges outbox delivery!
      return {
        snapshot: lockStepSnapshot,
        actionResult: null,
        duplicatePreserved: false,
        callbackAccepted: approvalOutcome.accepted,
      };
    }

    return this.continueAfterConsumeStep({
      lockedSnapshot: lockStepSnapshot,
      proposal: params.proposal,
      actorId: params.submission.actor.actorId,
      approvalOutcome,
      lambdaClient: params.lambdaClient,
      executeAtUtc,
      trustedClock: params.trustedClock,
      authorizationMode: params.authorizationMode,
      standingPolicyId: params.standingPolicyId,
      untrustedCommandOverride: params.untrustedCommandOverride,
    });
  }

  /**
   * Resumes a `PENDING_CALLBACK` outbox delivery after worker interruption without
   * re-consuming the single-use approval or double-dispatching AWS writes.
   */
  public async retryPendingOutboxDelivery(params: {
    readonly executionId: string;
    readonly proposal: Proposal;
    readonly lambdaClient: LambdaConcurrencyControlClient;
    readonly resumeAtUtc: string;
    readonly trustedClock?: () => string;
    readonly authorizationMode?: 'human-approval' | 'standing-policy-automation';
    readonly standingPolicyId?: string | null;
  }): Promise<{
    readonly snapshot: StepFunctionsExecutionSnapshot;
    readonly actionResult: DurableActionResult | null;
  }> {
    const existing = await this.store.getExecutionSnapshot(params.executionId);
    if (!existing) {
      throw new Error(`Execution '${params.executionId}' not found for outbox retry`);
    }
    if (existing.currentState !== 'ConsumeApprovalAndLock') {
      return { snapshot: existing, actionResult: existing.lastActionResult };
    }
    const approval = await this.store.getApproval(params.proposal.proposalId);
    const pendingItems = await this.store.listPendingOutboxItems(params.proposal.proposalId);
    const outboxItem = pendingItems[0] ?? null;
    if (!approval || approval.status !== 'APPROVED_CONSUMED' || !approval.consumedOperationKey) {
      throw new Error(`No consumed approval available for outbox retry on '${params.executionId}'`);
    }
    const resumeAtUtc = parseWithBoundary(
      'resumeAtUtc',
      UtcTimestampSchema,
      params.trustedClock?.() ?? new Date().toISOString(),
    );

    return this.continueAfterConsumeStep({
      lockedSnapshot: existing,
      proposal: params.proposal,
      actorId: approval.actorId ?? 'operator',
      approvalOutcome: {
        accepted: true,
        operationKey: approval.consumedOperationKey,
        outboxItem,
        reason: 'Retried pending outbox delivery after interruption.',
      },
      lambdaClient: params.lambdaClient,
      executeAtUtc: resumeAtUtc,
      trustedClock: params.trustedClock,
      authorizationMode: params.authorizationMode,
      standingPolicyId: params.standingPolicyId,
    });
  }

  private async continueAfterConsumeStep(params: {
    readonly lockedSnapshot: StepFunctionsExecutionSnapshot;
    readonly proposal: Proposal;
    readonly actorId: string;
    readonly approvalOutcome: {
      readonly accepted: boolean;
      readonly operationKey: string | null;
      readonly outboxItem: { readonly outboxId: string; readonly version: number } | null;
      readonly reason: string;
    };
    readonly lambdaClient: LambdaConcurrencyControlClient;
    readonly executeAtUtc: string;
    readonly trustedClock?: () => string;
    readonly authorizationMode?: 'human-approval' | 'standing-policy-automation';
    readonly standingPolicyId?: string | null;
    readonly untrustedCommandOverride?: {
      readonly rawApiName?: string;
      readonly reservedConcurrentExecutions?: number;
      readonly targetResourceId?: string;
    };
  }): Promise<{
    readonly snapshot: StepFunctionsExecutionSnapshot;
    readonly actionResult: DurableActionResult | null;
    readonly duplicatePreserved: boolean;
    readonly callbackAccepted: boolean;
  }> {
    const history = [...params.lockedSnapshot.transitionHistory];

    if (!params.approvalOutcome.accepted || !params.approvalOutcome.operationKey) {
      await this.store.revokePrivateCallbackToken(params.lockedSnapshot.executionId);
      history.push({
        fromState: 'ConsumeApprovalAndLock',
        toState: 'DeniedOrExpired',
        atUtc: params.executeAtUtc,
        note: params.approvalOutcome.reason,
      });
      const auditHead = await this.latestAuditHead();
      const deniedSnapshot = StepFunctionsExecutionSnapshotSchema.parse({
        ...params.lockedSnapshot,
        version: params.lockedSnapshot.version + 1,
        currentState: 'DeniedOrExpired',
        taskTokenDigest: null,
        auditSequenceHead: auditHead.sequence,
        auditCheckpointDigest: auditHead.digest,
        transitionHistory: history,
        updatedAtUtc: params.executeAtUtc,
      });
      await this.store.saveExecutionSnapshotIfVersion(
        deniedSnapshot,
        params.lockedSnapshot.version,
      );
      if (params.approvalOutcome.outboxItem) {
        await this.store.markOutboxDeliveredConditionally(
          params.approvalOutcome.outboxItem.outboxId,
          params.approvalOutcome.outboxItem.version,
          params.executeAtUtc,
        );
      }
      return {
        snapshot: deniedSnapshot,
        actionResult: null,
        duplicatePreserved: false,
        callbackAccepted: false,
      };
    }

    const opKey = params.approvalOutcome.operationKey;
    history.push({
      fromState: 'ConsumeApprovalAndLock',
      toState: 'ExecuteCatalogAction',
      atUtc: params.executeAtUtc,
      note: `Consumed approval into operation '${opKey}'; running Cedar pre-check and executor.`,
    });

    const actionResult = await executeAuthorizedProposal({
      store: this.store,
      lambdaClient: params.lambdaClient,
      proposal: params.proposal,
      executionId: params.lockedSnapshot.executionId,
      operationKey: opKey,
      authorizationMode: params.authorizationMode ?? 'human-approval',
      standingPolicyId: params.standingPolicyId ?? null,
      actorOrPolicyRef: params.actorId,
      nowUtc: params.executeAtUtc,
      trustedClock: params.trustedClock,
      untrustedCommandOverride: params.untrustedCommandOverride,
    });

    let nextState: StepFunctionsStateName;
    if (actionResult.verificationState === 'verified-applied') {
      nextState = 'VerifyPostActionAndBacklog';
    } else if (actionResult.verificationState === 'attempted-unverified') {
      nextState = 'RecoverAmbiguousAction';
    } else if (actionResult.verificationState === 'unknown') {
      nextState = 'HeldForHumanReview';
    } else {
      nextState = 'DeniedOrExpired';
    }

    await this.store.revokePrivateCallbackToken(params.lockedSnapshot.executionId);
    history.push({
      fromState: 'ExecuteCatalogAction',
      toState: nextState,
      atUtc: params.executeAtUtc,
      note: actionResult.reason,
    });

    const auditHead = await this.latestAuditHead();
    const updatedSnapshot = StepFunctionsExecutionSnapshotSchema.parse({
      ...params.lockedSnapshot,
      version: params.lockedSnapshot.version + 1,
      currentState: nextState,
      taskTokenDigest: null,
      executeOperationKey: opKey,
      lastActionResult: actionResult,
      auditSequenceHead: auditHead.sequence,
      auditCheckpointDigest: auditHead.digest,
      transitionHistory: history,
      updatedAtUtc: params.executeAtUtc,
    });
    await this.store.saveExecutionSnapshotIfVersion(
      updatedSnapshot,
      params.lockedSnapshot.version,
    );

    // Mark outbox DELIVERED strictly AFTER workflow snapshot acknowledges & persists!
    if (params.approvalOutcome.outboxItem) {
      await this.store.markOutboxDeliveredConditionally(
        params.approvalOutcome.outboxItem.outboxId,
        params.approvalOutcome.outboxItem.version,
        params.executeAtUtc,
      );
    }

    return {
      snapshot: updatedSnapshot,
      actionResult,
      duplicatePreserved: false,
      callbackAccepted: true,
    };
  }

  /**
   * Resumes a crashed worker in either `RecoverAmbiguousAction` (cap) or
   * `RecoverAmbiguousUndo` (undo) via read-only inspection without retrying mutations.
   */
  public async resumeAfterWorkerRestart(params: {
    readonly executionId: string;
    readonly lambdaClient: LambdaConcurrencyControlClient;
    readonly actorOrPolicyRef: string;
    readonly recoveredAtUtc: string;
    readonly trustedClock?: () => string;
  }): Promise<{
    readonly snapshot: StepFunctionsExecutionSnapshot;
    readonly recoveryResult: DurableActionResult;
  }> {
    const existing = await this.store.getExecutionSnapshot(params.executionId);
    if (!existing) {
      throw new Error(`No execution snapshot for '${params.executionId}'`);
    }
    const isExecuteRecovery = existing.currentState === 'RecoverAmbiguousAction';
    const isUndoRecovery = existing.currentState === 'RecoverAmbiguousUndo';
    if (!isExecuteRecovery && !isUndoRecovery) {
      throw new Error(
        `Execution '${params.executionId}' is in state '${existing.currentState}', not in a recoverable state`,
      );
    }
    const opKey = isUndoRecovery ? existing.undoOperationKey : existing.executeOperationKey;
    if (!opKey) {
      throw new Error(`Execution '${params.executionId}' missing operationKey for recovery`);
    }
    const recoveredAtUtc = parseWithBoundary(
      'recoveredAtUtc',
      UtcTimestampSchema,
      params.trustedClock?.() ?? new Date().toISOString(),
    );

    const recoveryResult = await recoverAmbiguousOperation({
      store: this.store,
      lambdaClient: params.lambdaClient,
      operationKey: opKey,
      actorOrPolicyRef: params.actorOrPolicyRef,
      recoveredAtUtc,
      trustedClock: params.trustedClock,
    });

    let nextState: StepFunctionsStateName;
    if (isExecuteRecovery) {
      if (recoveryResult.verificationState === 'verified-applied') {
        nextState = 'VerifyPostActionAndBacklog';
      } else if (recoveryResult.verificationState === 'verified-not-applied') {
        nextState = 'DeniedOrExpired';
      } else {
        nextState = 'HeldForHumanReview';
      }
    } else {
      if (recoveryResult.verificationState === 'verified-applied') {
        nextState = 'VerifyUndoReadBack';
      } else if (recoveryResult.verificationState === 'verified-not-applied') {
        nextState = 'DeniedOrExpired';
      } else {
        nextState = 'HeldForHumanReview';
      }
    }

    const history = [
      ...existing.transitionHistory,
      {
        fromState: existing.currentState,
        toState: nextState,
        atUtc: recoveredAtUtc,
        note: recoveryResult.reason,
      },
    ];
    const auditHead = await this.latestAuditHead();
    const updated = StepFunctionsExecutionSnapshotSchema.parse({
      ...existing,
      version: existing.version + 1,
      currentState: nextState,
      lastActionResult: recoveryResult,
      auditSequenceHead: auditHead.sequence,
      auditCheckpointDigest: auditHead.digest,
      transitionHistory: history,
      updatedAtUtc: recoveredAtUtc,
    });
    await this.store.saveExecutionSnapshotIfVersion(updated, existing.version);
    return { snapshot: updated, recoveryResult };
  }

  public async runFollowUpVerification(params: {
    readonly executionId: string;
    readonly lambdaClient: LambdaConcurrencyControlClient;
    readonly preActionTelemetry: FollowUpTelemetrySample | null;
    readonly postActionTelemetry: FollowUpTelemetrySample | null;
    readonly queueSnapshot: FollowUpQueueSample | null;
    readonly verifiedAtUtc: string;
    readonly trustedClock?: () => string;
    readonly actorOrPolicyRef: string;
  }): Promise<{
    readonly snapshot: StepFunctionsExecutionSnapshot;
    readonly verification: FollowUpVerificationResult;
  }> {
    const existing = await this.store.getExecutionSnapshot(params.executionId);
    if (!existing || !existing.executeOperationKey) {
      throw new Error(`Execution '${params.executionId}' missing executeOperationKey`);
    }
    const verification = await verifyPostActionAndBacklog({
      store: this.store,
      lambdaClient: params.lambdaClient,
      incidentId: existing.incidentId,
      operationKey: existing.executeOperationKey,
      preActionTelemetry: params.preActionTelemetry,
      postActionTelemetry: params.postActionTelemetry,
      queueSnapshot: params.queueSnapshot,
      verifiedAtUtc: params.verifiedAtUtc,
      trustedClock: params.trustedClock,
      actorOrPolicyRef: params.actorOrPolicyRef,
    });

    const nextState: StepFunctionsStateName =
      verification.incidentOutcomeStatus === 'conflict-preserved'
        ? 'HeldForHumanReview'
        : 'AwaitingExplicitUndo';

    const history = [
      ...existing.transitionHistory,
      {
        fromState: existing.currentState,
        toState: nextState,
        atUtc: verification.verifiedAtUtc,
        note: verification.reason,
      },
    ];
    const auditHead = await this.latestAuditHead();
    const updated = StepFunctionsExecutionSnapshotSchema.parse({
      ...existing,
      version: existing.version + 1,
      currentState: nextState,
      lastFollowUpVerification: verification,
      auditSequenceHead: auditHead.sequence,
      auditCheckpointDigest: auditHead.digest,
      transitionHistory: history,
      updatedAtUtc: verification.verifiedAtUtc,
    });
    await this.store.saveExecutionSnapshotIfVersion(updated, existing.version);
    return { snapshot: updated, verification };
  }

  public async executeUndoInWorkflow(params: {
    readonly executionId: string;
    readonly undoRequest: UndoRequest;
    readonly lambdaClient: LambdaConcurrencyControlClient;
    readonly trustedClock?: () => string;
  }): Promise<{
    readonly snapshot: StepFunctionsExecutionSnapshot;
    readonly undoResult: DurableActionResult;
  }> {
    const existing = await this.store.getExecutionSnapshot(params.executionId);
    if (!existing) {
      throw new Error(`Execution '${params.executionId}' not found`);
    }
    if (
      existing.currentState !== 'AwaitingExplicitUndo' &&
      existing.currentState !== 'VerifyPostActionAndBacklog'
    ) {
      throw new Error(
        `Execution '${params.executionId}' cannot undo from state '${existing.currentState}'`,
      );
    }

    const undoResult = await executeVerifiedUndo({
      store: this.store,
      lambdaClient: params.lambdaClient,
      undoRequest: params.undoRequest,
      trustedClock: params.trustedClock,
    });

    let nextState: StepFunctionsStateName;
    if (undoResult.verificationState === 'verified-applied') {
      nextState = 'VerifyUndoReadBack';
    } else if (undoResult.verificationState === 'attempted-unverified') {
      nextState = 'RecoverAmbiguousUndo';
    } else if (undoResult.heldForReview) {
      nextState = 'HeldForHumanReview';
    } else {
      nextState = 'DeniedOrExpired';
    }

    const history = [
      ...existing.transitionHistory,
      {
        fromState: existing.currentState,
        toState: nextState,
        atUtc: undoResult.evaluatedAtUtc,
        note: undoResult.reason,
      },
    ];
    const auditHead = await this.latestAuditHead();
    const updated = StepFunctionsExecutionSnapshotSchema.parse({
      ...existing,
      version: existing.version + 1,
      currentState: nextState,
      undoOperationKey: undoResult.operationKey,
      lastActionResult: undoResult,
      auditSequenceHead: auditHead.sequence,
      auditCheckpointDigest: auditHead.digest,
      transitionHistory: history,
      updatedAtUtc: undoResult.evaluatedAtUtc,
    });
    await this.store.saveExecutionSnapshotIfVersion(updated, existing.version);
    return { snapshot: updated, undoResult };
  }

  public async runPostUndoVerification(params: {
    readonly executionId: string;
    readonly lambdaClient: LambdaConcurrencyControlClient;
    readonly queueSnapshot: FollowUpQueueSample | null;
    readonly postUndoTelemetry: FollowUpTelemetrySample | null;
    readonly verifiedAtUtc: string;
    readonly trustedClock?: () => string;
    readonly actorOrPolicyRef: string;
  }): Promise<{
    readonly snapshot: StepFunctionsExecutionSnapshot;
    readonly verification: FollowUpVerificationResult;
  }> {
    const existing = await this.store.getExecutionSnapshot(params.executionId);
    if (!existing || !existing.undoOperationKey) {
      throw new Error(`Execution '${params.executionId}' missing undoOperationKey`);
    }
    const verification = await verifyPostUndoRecovery({
      store: this.store,
      lambdaClient: params.lambdaClient,
      incidentId: existing.incidentId,
      undoOperationKey: existing.undoOperationKey,
      queueSnapshot: params.queueSnapshot,
      postUndoTelemetry: params.postUndoTelemetry,
      verifiedAtUtc: params.verifiedAtUtc,
      trustedClock: params.trustedClock,
      actorOrPolicyRef: params.actorOrPolicyRef,
    });

    const nextState: StepFunctionsStateName =
      verification.incidentOutcomeStatus === 'conflict-preserved'
        ? 'HeldForHumanReview'
        : 'Completed';

    const history = [
      ...existing.transitionHistory,
      {
        fromState: existing.currentState,
        toState: nextState,
        atUtc: verification.verifiedAtUtc,
        note: verification.reason,
      },
    ];
    const auditHead = await this.latestAuditHead();
    const updated = StepFunctionsExecutionSnapshotSchema.parse({
      ...existing,
      version: existing.version + 1,
      currentState: nextState,
      lastFollowUpVerification: verification,
      auditSequenceHead: auditHead.sequence,
      auditCheckpointDigest: auditHead.digest,
      transitionHistory: history,
      updatedAtUtc: verification.verifiedAtUtc,
    });
    await this.store.saveExecutionSnapshotIfVersion(updated, existing.version);
    return { snapshot: updated, verification };
  }
}
