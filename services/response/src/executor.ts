import {
  canonicalJson,
  canonicalizeProposalForDigest,
  canonicalizeUndoForDigest,
  FollowUpQueueSampleSchema,
  FollowUpTelemetrySampleSchema,
  FollowUpVerificationResultSchema,
  LambdaConcurrencySnapshotSchema,
  OperationRecordSchema,
  parseApprovalSubmission,
  parseDurableActionResult,
  parseProposal,
  parseResponseControlState,
  parseUndoRequest,
  parseWithBoundary,
  parseWorkloadIntent,
  SCHEMA_VERSION_V1,
  UtcTimestampSchema,
  type AuthenticatedActor,
  type ApprovalOutboxRecord,
  type CedarDecision,
  type DurableActionResult,
  type FollowUpQueueSample,
  type FollowUpTelemetrySample,
  type FollowUpVerificationResult,
  type LambdaConcurrencySnapshot,
  type MfaAssurance,
  type OperationRecord,
  type Proposal,
  type ResponseControlState,
  type ResponseOutcome,
  type ResponseVerificationState,
  type StandingPolicy,
  type UndoRequest,
  type WorkloadIntent,
} from '@credit-guard/contracts';
import { appendDurableAuditEntry, sha256Hex } from './audit-ledger.js';
import { evaluateCedarPolicy } from './cedar-policy.js';
import {
  buildTargetKey,
  ConditionalCheckFailedError,
  TargetWriteHoldError,
  type DynamoDbResponseStore,
} from './dynamodb-store.js';
import { checkLiveTagProtection, type LambdaConcurrencyControlClient } from './lambda-concurrency-client.js';

function actorCanAct(actor: AuthenticatedActor | null, now: string, accountAlias: string, accountId: string, undo = false): actor is AuthenticatedActor {
  if (!actor || !actor.mfaVerified || actor.accountAlias !== accountAlias || actor.expectedAwsAccountId !== accountId) return false;
  const time = Date.parse(now);
  return time >= Date.parse(actor.authenticatedAtUtc) &&
    time < Date.parse(actor.sessionExpiresAtUtc) &&
    actor.roles.some(role => role === 'credit-guard:approver' || role === 'credit-guard:operator' || (undo && role === 'credit-guard:undo-operator'));
}

function isInstantInProtectedWindow(referenceUtc: string, intent: WorkloadIntent): boolean {
  const t = Date.parse(referenceUtc);
  return intent.protectedWindows.some(
    (window) => t >= Date.parse(window.startUtc) && t < Date.parse(window.endUtc),
  );
}

export function computeExpectedProposalDigest(
  proposal: Proposal,
  sha256: (input: string) => string = sha256Hex,
): string {
  return sha256(
    canonicalizeProposalForDigest({
      accountAlias: proposal.accountAlias,
      region: proposal.region,
      resourceId: proposal.resourceId,
      service: proposal.service,
      mode: proposal.mode,
      dryRun: proposal.dryRun,
      action: proposal.action,
      parameters: proposal.parameters,
      observedPreState: proposal.observedPreState,
      policyVersion: proposal.policyVersion,
      expiresAtUtc: proposal.expiresAtUtc,
    }),
  );
}

export function computeExpectedUndoDigest(
  undoReq: UndoRequest,
  sha256: (input: string) => string = sha256Hex,
): string {
  return sha256(
    canonicalizeUndoForDigest({
      undoProposalId: undoReq.undoProposalId,
      executionId: undoReq.executionId,
      originalOperationKey: undoReq.originalOperationKey,
      originalProposalId: undoReq.originalProposalId,
      originalProposalDigest: undoReq.originalProposalDigest,
      accountAlias: undoReq.accountAlias,
      region: undoReq.region,
      resourceId: undoReq.resourceId,
      service: undoReq.service,
      action: undoReq.action,
      dryRun: undoReq.dryRun,
      expectedCurrentConfig: undoReq.expectedCurrentConfig,
      restoreTargetConfig: undoReq.restoreTargetConfig,
      policyVersion: undoReq.policyVersion,
      expiresAtUtc: undoReq.expiresAtUtc,
    }),
  );
}

function makeDeniedCedarDecision(policyVersion: string, reason: string): CedarDecision {
  return {
    decision: 'deny',
    policyVersion,
    matchedPermitStatements: [],
    matchedForbidStatements: [],
    reasons: [reason],
  };
}

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return `${err.name}: ${err.message}`;
  }
  return String(err);
}

export interface InitializeApprovalParams {
  readonly store: DynamoDbResponseStore;
  readonly proposal: Proposal;
  readonly executionId?: string | null;
}

export async function initializePendingApproval(params: InitializeApprovalParams): Promise<void> {
  const proposal = parseProposal(params.proposal);
  const targetKey = buildTargetKey({
    accountAlias: proposal.accountAlias,
    region: proposal.region,
    service: proposal.service,
    resourceId: proposal.resourceId,
  });
  await params.store.putApprovalIfAbsent({
    schemaVersion: SCHEMA_VERSION_V1,
    pk: `PROPOSAL#${proposal.proposalId}`,
    sk: 'APPROVAL',
    version: 1,
    status: 'PENDING',
    executionId: params.executionId ?? null,
    proposalId: proposal.proposalId,
    proposalDigest: proposal.proposalDigest,
    targetKey,
    policyVersion: proposal.policyVersion,
    actorId: null,
    actorAccountAlias: null,
    actorExpectedAwsAccountId: null,
    decision: null,
    decidedAtUtc: null,
    expiresAtUtc: proposal.expiresAtUtc,
    consumedOperationKey: null,
  });
}

export async function initializePendingUndoApproval(params: {
  readonly store: DynamoDbResponseStore;
  readonly undoRequest: UndoRequest;
}): Promise<void> {
  const undoReq = parseUndoRequest(params.undoRequest);
  const targetKey = buildTargetKey({
    accountAlias: undoReq.accountAlias,
    region: undoReq.region,
    service: 'aws-lambda',
    resourceId: undoReq.resourceId,
  });
  await params.store.putUndoApprovalIfAbsent({
    schemaVersion: SCHEMA_VERSION_V1,
    pk: `UNDO#${undoReq.undoProposalId}`,
    sk: 'APPROVAL',
    version: 1,
    status: 'PENDING',
    undoProposalId: undoReq.undoProposalId,
    executionId: undoReq.executionId,
    originalOperationKey: undoReq.originalOperationKey,
    originalProposalId: undoReq.originalProposalId,
    originalProposalDigest: undoReq.originalProposalDigest,
    undoDigest: undoReq.undoDigest,
    targetKey,
    policyVersion: undoReq.policyVersion,
    actorId: null,
    actorAccountAlias: null,
    actorExpectedAwsAccountId: null,
    decidedAtUtc: null,
    expiresAtUtc: undoReq.expiresAtUtc,
    consumedUndoOperationKey: null,
  });
}

export interface ConsumeApprovalParams {
  readonly store: DynamoDbResponseStore;
  readonly proposal: unknown;
  readonly submission: unknown;
  readonly executionId?: string | null;
  readonly outboxId?: string;
  readonly operationKey?: string;
  readonly correlationId?: string;
  readonly trustedClock?: () => string;
  readonly sha256?: (input: string) => string;
}

export interface ConsumeApprovalOutcome {
  readonly accepted: boolean;
  readonly outcome: ResponseOutcome;
  readonly operationKey: string | null;
  readonly outboxItem: ApprovalOutboxRecord | null;
  readonly reason: string;
}

export async function consumeSingleUseApproval(
  params: ConsumeApprovalParams,
): Promise<ConsumeApprovalOutcome> {
  const proposal = parseProposal(params.proposal);
  const submission = parseApprovalSubmission(params.submission);
  const hashFn = params.sha256 ?? sha256Hex;
  const correlationId = params.correlationId ?? `corr-${proposal.proposalId}`;
  const trustedNowUtc = parseWithBoundary(
    'trustedNowUtc',
    UtcTimestampSchema,
    params.trustedClock?.() ?? new Date().toISOString(),
  );
  const operationKey =
    params.operationKey ??
    `op-exec-${proposal.proposalId}-${hashFn(`${proposal.proposalId}:${submission.decidedAtUtc}`).slice(0, 10)}`;
  const outboxId = params.outboxId ?? `outbox-${proposal.proposalId}-${submission.decision}`;
  const expectedExecutionId = params.executionId ?? submission.executionId ?? null;

  const recordDeniedApproval = async (outcome: ResponseOutcome, reason: string) => {
    await appendDurableAuditEntry({
      store: params.store,
      correlationId,
      accountAlias: proposal.accountAlias,
      region: proposal.region,
      resourceId: proposal.resourceId,
      actorOrPolicyRef: submission.actor.actorId,
      phase: 'approval',
      operationKey,
      proposalDigest: proposal.proposalDigest,
      outcome,
      verificationState: 'not-attempted',
      ...(submission.actor.mfaAssurance ? { mfaAssurance: submission.actor.mfaAssurance } : {}),
      reason,
      recordedAtUtc: trustedNowUtc,
      sha256: hashFn,
    });
    return {
      accepted: false,
      outcome,
      operationKey: null,
      outboxItem: null,
      reason,
    };
  };

  // Reload trusted controls from store for account verification
  const controlState = await params.store.getTrustedControlState(
    proposal.accountAlias,
    proposal.region,
    proposal.resourceId,
  );
  if (!controlState) {
    return recordDeniedApproval(
      'denied-missing-trusted-state',
      `Refused (A03/A08): trusted control state missing for ${proposal.accountAlias}/${proposal.region}/${proposal.resourceId}.`,
    );
  }

  // Reload trusted actor identity when registered (if not in trusted actor registry, fail closed)
  const trustedActor =
    await params.store.getTrustedActorIdentity(submission.actor.actorId);
  if (!trustedActor) return recordDeniedApproval('denied-unauthenticated-actor', 'Trusted actor identity missing.');

  // A03: Actor authentication & MFA/session window check
  const nowMs = Date.parse(trustedNowUtc);
  const authMs = Date.parse(trustedActor.authenticatedAtUtc);
  const sessionExpMs = Date.parse(trustedActor.sessionExpiresAtUtc);
  const hasApproverRole =
    trustedActor.roles.includes('credit-guard:approver') ||
    trustedActor.roles.includes('credit-guard:operator');
  if (
    !trustedActor.mfaVerified ||
    !hasApproverRole ||
    nowMs < authMs ||
    nowMs >= sessionExpMs
  ) {
    return recordDeniedApproval(
      'denied-unauthenticated-actor',
      'Refused (A03): actor is unauthenticated, lacks approver role, or session is expired.',
    );
  }

  // A03: Wrong-account check
  if (
    trustedActor.accountAlias !== proposal.accountAlias ||
    submission.accountAlias !== proposal.accountAlias ||
    trustedActor.expectedAwsAccountId !== controlState.expectedAwsAccountId ||
    submission.actor.expectedAwsAccountId !== trustedActor.expectedAwsAccountId
  ) {
    return recordDeniedApproval(
      'denied-wrong-account',
      'Refused (A03): actor account scope does not match authorized AWS account.',
    );
  }

  // A04: Digest, policy, and target immutability binding (mode & dryRun are part of digest!)
  const canonicalDigest = computeExpectedProposalDigest(proposal, hashFn);
  if (
    proposal.proposalDigest !== canonicalDigest ||
    submission.proposalDigest !== proposal.proposalDigest ||
    submission.proposalId !== proposal.proposalId ||
    submission.region !== proposal.region ||
    submission.resourceId !== proposal.resourceId ||
    submission.action !== proposal.action
  ) {
    return recordDeniedApproval(
      'denied-digest-mismatch',
      'Refused (A04): approval submission digest or target does not match immutable canonical proposal.',
    );
  }

  const approvalRecord = await params.store.getApproval(proposal.proposalId);
  if (!approvalRecord) {
    return recordDeniedApproval(
      'denied-approval-already-consumed',
      `Refused (A04): pending approval record for '${proposal.proposalId}' does not exist.`,
    );
  }

  if (approvalRecord.executionId !== expectedExecutionId) {
    return recordDeniedApproval(
      'denied-execution-binding-mismatch',
      `Refused (A04): approval execution binding mismatch (expected '${String(approvalRecord.executionId)}', got '${String(expectedExecutionId)}').`,
    );
  }

  const taskTokenDigest = submission.taskToken ? hashFn(submission.taskToken) : null;

  // A03: Expiry check
  if (nowMs >= Date.parse(approvalRecord.expiresAtUtc)) {
    try {
      const expiredOutbox: ApprovalOutboxRecord = {
        schemaVersion: SCHEMA_VERSION_V1,
        pk: `OUTBOX#${proposal.proposalId}`,
        sk: `ITEM#${outboxId}`,
        version: 1,
        outboxId,
        executionId: approvalRecord.executionId,
        proposalId: proposal.proposalId,
        proposalDigest: proposal.proposalDigest,
        operationKey,
        decision: 'expire',
        taskTokenDigest,
        deliveryStatus: 'PENDING_CALLBACK',
        attemptCount: 0,
        createdAtUtc: trustedNowUtc,
        deliveredAtUtc: null,
      };
      await params.store.transitionApprovalAndEnqueueOutbox({
        proposalId: proposal.proposalId,
        expectedVersion: approvalRecord.version,
        expectedDigest: proposal.proposalDigest,
        expectedExecutionId: approvalRecord.executionId,
        nextStatus: 'EXPIRED',
        actorId: trustedActor.actorId,
        actorAccountAlias: trustedActor.accountAlias,
        actorExpectedAwsAccountId: trustedActor.expectedAwsAccountId,
        ...(submission.actor.mfaAssurance ? { mfaAssurance: submission.actor.mfaAssurance } : {}),
        decision: submission.decision,
        decidedAtUtc: trustedNowUtc,
        consumedOperationKey: null,
        outboxItem: expiredOutbox,
      });
    } catch {
      // Concurrent transition handled cleanly below
    }
    return recordDeniedApproval(
      'denied-expired',
      `Refused (A03): proposal '${proposal.proposalId}' expired at ${approvalRecord.expiresAtUtc}.`,
    );
  }

  // A03: Declined decision
  if (submission.decision === 'decline') {
    const declineOutbox: ApprovalOutboxRecord = {
      schemaVersion: SCHEMA_VERSION_V1,
      pk: `OUTBOX#${proposal.proposalId}`,
      sk: `ITEM#${outboxId}`,
      version: 1,
      outboxId,
      executionId: approvalRecord.executionId,
      proposalId: proposal.proposalId,
      proposalDigest: proposal.proposalDigest,
      operationKey,
      decision: 'decline',
      taskTokenDigest,
      deliveryStatus: 'PENDING_CALLBACK',
      attemptCount: 0,
      createdAtUtc: trustedNowUtc,
      deliveredAtUtc: null,
    };
    try {
      const transitioned = await params.store.transitionApprovalAndEnqueueOutbox({
        proposalId: proposal.proposalId,
        expectedVersion: approvalRecord.version,
        expectedDigest: proposal.proposalDigest,
        expectedExecutionId: approvalRecord.executionId,
        nextStatus: 'DECLINED',
        actorId: trustedActor.actorId,
        actorAccountAlias: trustedActor.accountAlias,
        actorExpectedAwsAccountId: trustedActor.expectedAwsAccountId,
        ...(submission.actor.mfaAssurance ? { mfaAssurance: submission.actor.mfaAssurance } : {}),
        decision: 'decline',
        decidedAtUtc: trustedNowUtc,
        consumedOperationKey: null,
        outboxItem: declineOutbox,
      });
      await appendDurableAuditEntry({
        store: params.store,
        correlationId,
        accountAlias: proposal.accountAlias,
        region: proposal.region,
        resourceId: proposal.resourceId,
        actorOrPolicyRef: trustedActor.actorId,
        phase: 'approval',
        operationKey,
        proposalDigest: proposal.proposalDigest,
        outcome: 'denied-declined',
        verificationState: 'not-attempted',
        ...(submission.actor.mfaAssurance ? { mfaAssurance: submission.actor.mfaAssurance } : {}),
        reason: `Refused (A03): operator '${trustedActor.actorId}' declined proposal.`,
        recordedAtUtc: trustedNowUtc,
        sha256: hashFn,
      });
      return {
        accepted: false,
        outcome: 'denied-declined',
        operationKey: null,
        outboxItem: transitioned.outboxItem,
        reason: `Refused (A03): operator '${trustedActor.actorId}' declined proposal.`,
      };
    } catch (error) {
      if (error instanceof ConditionalCheckFailedError) {
        return recordDeniedApproval(
          'denied-approval-already-consumed',
          `Refused (A04): approval '${proposal.proposalId}' already consumed or modified.`,
        );
      }
      throw error;
    }
  }

  // Approve: conditional single-use consume + atomic PENDING_CALLBACK outbox write
  const approveOutbox: ApprovalOutboxRecord = {
    schemaVersion: SCHEMA_VERSION_V1,
    pk: `OUTBOX#${proposal.proposalId}`,
    sk: `ITEM#${outboxId}`,
    version: 1,
    outboxId,
    executionId: approvalRecord.executionId,
    proposalId: proposal.proposalId,
    proposalDigest: proposal.proposalDigest,
    operationKey,
    decision: 'approve',
    taskTokenDigest,
    deliveryStatus: 'PENDING_CALLBACK',
    attemptCount: 0,
    createdAtUtc: trustedNowUtc,
    deliveredAtUtc: null,
    boundProposal: proposal,
  };

  try {
    const transitioned = await params.store.transitionApprovalAndEnqueueOutbox({
      proposalId: proposal.proposalId,
      expectedVersion: approvalRecord.version,
      expectedDigest: proposal.proposalDigest,
      expectedExecutionId: approvalRecord.executionId,
      nextStatus: 'APPROVED_CONSUMED',
      actorId: trustedActor.actorId,
      actorAccountAlias: trustedActor.accountAlias,
      actorExpectedAwsAccountId: trustedActor.expectedAwsAccountId,
      ...(submission.actor.mfaAssurance ? { mfaAssurance: submission.actor.mfaAssurance } : {}),
      decision: 'approve',
      decidedAtUtc: trustedNowUtc,
      consumedOperationKey: operationKey,
      outboxItem: approveOutbox,
    });
    await appendDurableAuditEntry({
      store: params.store,
      correlationId,
      accountAlias: proposal.accountAlias,
      region: proposal.region,
      resourceId: proposal.resourceId,
      actorOrPolicyRef: trustedActor.actorId,
      phase: 'approval',
      operationKey,
      proposalDigest: proposal.proposalDigest,
      outcome: 'executed-verified',
      verificationState: 'not-attempted',
      ...(submission.actor.mfaAssurance ? { mfaAssurance: submission.actor.mfaAssurance } : {}),
      reason: `Single-use approval consumed by '${trustedActor.actorId}' and outbox item '${outboxId}' persisted (PENDING_CALLBACK).`,
      recordedAtUtc: trustedNowUtc,
      sha256: hashFn,
    });
    return {
      accepted: true,
      outcome: 'executed-verified',
      operationKey,
      outboxItem: transitioned.outboxItem,
      reason: `Single-use approval consumed cleanly under operation '${operationKey}'.`,
    };
  } catch (error) {
    if (error instanceof ConditionalCheckFailedError) {
      return recordDeniedApproval(
        'denied-approval-already-consumed',
        `Refused (A04): single-use approval '${proposal.proposalId}' was already consumed.`,
      );
    }
    throw error;
  }
}

export interface ExecuteAuthorizedProposalParams {
  readonly store: DynamoDbResponseStore;
  readonly lambdaClient: LambdaConcurrencyControlClient;
  readonly proposal: unknown;
  readonly executionId?: string | null;
  readonly operationKey: string;
  readonly idempotencyKey?: string;
  readonly authorizationMode: 'human-approval' | 'standing-policy-automation';
  readonly standingPolicyId?: string | null;
  readonly actorOrPolicyRef: string;
  readonly nowUtc: string;
  readonly trustedClock?: () => string;
  readonly killSwitchEngaged?: boolean;
  readonly untrustedCommandOverride?: {
    readonly rawApiName?: string;
    readonly reservedConcurrentExecutions?: number;
    readonly targetResourceId?: string;
  };
  readonly correlationId?: string;
  readonly sha256?: (input: string) => string;
}

function buildNonAttemptedResult(params: {
  readonly operationKey: string;
  readonly idempotencyKey: string;
  readonly phase: 'execute' | 'undo';
  readonly proposalId: string;
  readonly proposalDigest: string;
  readonly priorOperationKey: string | null;
  readonly outcome: ResponseOutcome;
  readonly observedConfig: LambdaConcurrencySnapshot;
  readonly intendedConfig: LambdaConcurrencySnapshot;
  readonly cedarDecision: CedarDecision;
  readonly reason: string;
  readonly evaluatedAtUtc: string;
  readonly heldForReview?: boolean;
  readonly verificationState?: ResponseVerificationState;
  readonly unchangedStateConfirmed?: boolean;
}): DurableActionResult {
  return parseDurableActionResult({
    schemaVersion: SCHEMA_VERSION_V1,
    operationKey: params.operationKey,
    idempotencyKey: params.idempotencyKey,
    phase: params.phase,
    proposalId: params.proposalId,
    proposalDigest: params.proposalDigest,
    priorOperationKey: params.priorOperationKey,
    outcome: params.outcome,
    verificationState: params.verificationState ?? 'not-attempted',
    authorized: false,
    writeAttempted: false,
    mutationConfirmed: false,
    unchangedStateConfirmed: params.unchangedStateConfirmed ?? true,
    heldForReview: params.heldForReview ?? false,
    observedBeforeConfig: params.observedConfig,
    intendedConfig: params.intendedConfig,
    observedAfterConfig: params.observedConfig,
    readBackAtUtc: params.observedConfig.observedAtUtc,
    cedarDecision: params.cedarDecision,
    reason: params.reason,
    evaluatedAtUtc: params.evaluatedAtUtc,
  });
}

export async function executeAuthorizedProposal(
  params: ExecuteAuthorizedProposalParams,
): Promise<DurableActionResult> {
  const proposal = parseProposal(params.proposal);
  const trustedNowUtc = parseWithBoundary(
    'trustedNowUtc',
    UtcTimestampSchema,
    params.trustedClock?.() ?? new Date().toISOString(),
  );
  const hashFn = params.sha256 ?? sha256Hex;
  const correlationId = params.correlationId ?? `corr-${proposal.proposalId}`;
  const idempotencyKey =
    params.idempotencyKey ?? `idem-${params.operationKey}-${proposal.proposalDigest}`;
  const targetKey = buildTargetKey({
    accountAlias: proposal.accountAlias,
    region: proposal.region,
    service: proposal.service,
    resourceId: proposal.resourceId,
  });
  const expectedExecutionId = params.executionId ?? null;

  const intendedConfig = LambdaConcurrencySnapshotSchema.parse({
    reservedConcurrentExecutions: proposal.parameters.reservedConcurrentExecutions,
    configVersion: proposal.observedPreState.configVersion,
    observedAtUtc: trustedNowUtc,
  });

  const fallbackBeforeSnapshot = LambdaConcurrencySnapshotSchema.parse({
    reservedConcurrentExecutions: proposal.observedPreState.reservedConcurrentExecutions,
    configVersion: proposal.observedPreState.configVersion,
    observedAtUtc: trustedNowUtc,
  });

  let auditMfaAssurance: MfaAssurance | undefined;
  const denyWithoutMutation = async (
    outcome: ResponseOutcome,
    reason: string,
    observedBefore: LambdaConcurrencySnapshot = fallbackBeforeSnapshot,
    cedarDecision?: CedarDecision,
  ): Promise<DurableActionResult> => {
    const cedar = cedarDecision ?? makeDeniedCedarDecision(proposal.policyVersion, reason);
    await appendDurableAuditEntry({
      store: params.store,
      correlationId,
      accountAlias: proposal.accountAlias,
      region: proposal.region,
      resourceId: proposal.resourceId,
      actorOrPolicyRef: params.actorOrPolicyRef,
      phase: 'execute',
      operationKey: params.operationKey,
      proposalDigest: proposal.proposalDigest,
      outcome,
      verificationState: 'not-attempted',
      ...(auditMfaAssurance ? { mfaAssurance: auditMfaAssurance } : {}),
      reason,
      recordedAtUtc: trustedNowUtc,
      sha256: hashFn,
    });
    return buildNonAttemptedResult({
      operationKey: params.operationKey,
      idempotencyKey,
      phase: 'execute',
      proposalId: proposal.proposalId,
      proposalDigest: proposal.proposalDigest,
      priorOperationKey: null,
      outcome,
      observedConfig: observedBefore,
      intendedConfig,
      cedarDecision: cedar,
      reason,
      evaluatedAtUtc: trustedNowUtc,
    });
  };

  // FR-14/15/22: Reload trusted controlState and intent from DynamoDB store BEFORE anything else
  const controlState = await params.store.getTrustedControlState(
    proposal.accountAlias,
    proposal.region,
    proposal.resourceId,
  );
  const intent = await params.store.getTrustedWorkloadIntent(
    proposal.accountAlias,
    proposal.region,
    proposal.resourceId,
  );
  if (!controlState || !intent) {
    return denyWithoutMutation(
      'denied-missing-trusted-state',
      'Denied (A02-04): trusted control state or workload intent missing from DynamoDB store; fail-closed.',
    );
  }

  // Canonical digest re-verification (binds mode & dryRun!)
  const canonicalDigest = computeExpectedProposalDigest(proposal, hashFn);
  if (proposal.proposalDigest !== canonicalDigest) {
    return denyWithoutMutation(
      'denied-digest-mismatch',
      'Denied (A04): proposal digest failed canonical verification (including mode/dryRun binding).',
    );
  }

  // Reject dry-run or deployment kill switch at EITHER proposal OR control-state layer
  if (params.killSwitchEngaged || proposal.dryRun || controlState.dryRun) {
    return denyWithoutMutation(
      'denied-dry-run-or-paused',
      params.killSwitchEngaged
        ? 'Denied (A02/FR-22): deployment mutation kill switch engaged (CREDIT_GUARD_MUTATIONS_ENABLED!=true); zero AWS writes and zero control-plane writes.'
        : proposal.dryRun
          ? 'Denied (A02): proposal dryRun=true prevents AWS mutation; toggle requires a new approved proposal.'
          : 'Denied (A02): trusted controlState dryRun=true prevents AWS mutation.',
    );
  }

  // Verify authorization strictly from trusted storage (never digest alone!)
  let standingPolicy: StandingPolicy | null = null;
  if (params.authorizationMode === 'human-approval') {
    const approval = await params.store.getApproval(proposal.proposalId);
    if (!approval) {
      return denyWithoutMutation(
        'denied-approval-already-consumed',
        `Denied (A03/A04): no stored approval decision exists for proposal '${proposal.proposalId}'.`,
      );
    }
    auditMfaAssurance = approval.mfaAssurance ?? undefined;
    if (
      approval.status !== 'APPROVED_CONSUMED' ||
      approval.decision !== 'approve' ||
      approval.consumedOperationKey !== params.operationKey
    ) {
      return denyWithoutMutation(
        'denied-approval-already-consumed',
        `Denied (A04): stored approval not consumed for operationKey '${params.operationKey}' (status=${approval.status}, consumedOp=${String(approval.consumedOperationKey)}).`,
      );
    }
    if (approval.executionId !== expectedExecutionId) {
      return denyWithoutMutation(
        'denied-execution-binding-mismatch',
        `Denied (A04): approval executionId '${String(approval.executionId)}' does not match execution '${String(expectedExecutionId)}'.`,
      );
    }
    if (
      approval.proposalDigest !== proposal.proposalDigest ||
      approval.targetKey !== targetKey ||
      approval.policyVersion !== controlState.policyVersion
    ) {
      return denyWithoutMutation(
        'denied-digest-mismatch',
        'Denied (A04): stored approval digest, targetKey, or policyVersion disagrees with execution scope.',
      );
    }
    if (
      approval.actorAccountAlias !== proposal.accountAlias ||
      approval.actorExpectedAwsAccountId !== controlState.expectedAwsAccountId ||
      approval.actorId !== params.actorOrPolicyRef
    ) {
      return denyWithoutMutation(
        'denied-wrong-account',
        'Denied (A03): stored approval actor or AWS account binding does not match execution context.',
      );
    }
    const registeredActor = approval.actorId
      ? await params.store.getTrustedActorIdentity(approval.actorId)
      : null;
    if (
      !actorCanAct(registeredActor, trustedNowUtc, proposal.accountAlias, controlState.expectedAwsAccountId)
    ) {
      return denyWithoutMutation(
        'denied-unauthenticated-actor',
        'Denied (A03): trusted actor MFA/session invalid at write time.',
      );
    }
    if (Date.parse(trustedNowUtc) >= Date.parse(approval.expiresAtUtc)) {
      return denyWithoutMutation(
        'denied-expired',
        `Denied (A03): consumed approval expired at ${approval.expiresAtUtc} before write.`,
      );
    }
  } else {
    // standing-policy-automation MUST reload active standing policy from trusted storage!
    if (!controlState.emergencyBrakeEnabled) {
      return denyWithoutMutation(
        'denied-dry-run-or-paused',
        'Denied (A02): emergency brake disabled in trusted controls; automation disabled.',
      );
    }
    if (!params.standingPolicyId) {
      return denyWithoutMutation(
        'denied-cedar-policy',
        'Denied (A08): standing-policy automation requires a standingPolicyId stored in trusted storage.',
      );
    }
    standingPolicy = await params.store.getTrustedStandingPolicy(params.standingPolicyId);
    if (!standingPolicy) {
      return denyWithoutMutation(
        'denied-cedar-policy',
        `Denied (A08): standing policy '${params.standingPolicyId}' not found in trusted storage; automation disabled.`,
      );
    }
  }

  // A06: Untrusted instruction / parameter injection check before locking or calling AWS
  if (params.untrustedCommandOverride) {
    const override = params.untrustedCommandOverride;
    const unsupportedApi =
      override.rawApiName !== undefined && override.rawApiName !== 'PutFunctionConcurrency';
    const paramMismatch =
      override.reservedConcurrentExecutions !== undefined &&
      override.reservedConcurrentExecutions !== proposal.parameters.reservedConcurrentExecutions;
    const targetMismatch =
      override.targetResourceId !== undefined && override.targetResourceId !== proposal.resourceId;
    if (unsupportedApi || paramMismatch || targetMismatch) {
      const observedBefore = await params.lambdaClient.getConcurrencyState({
        functionName: proposal.resourceId,
        observedAtUtc: trustedNowUtc,
      });
      return denyWithoutMutation(
        'denied-untrusted-command',
        'Denied (A06): executor rejected untrusted command or parameter override outside digest-verified catalog proposal.',
        observedBefore,
      );
    }
  }

  // A04: Idempotent operation check
  const existingIdempotentOp = await params.store.getOperationByIdempotencyKey(idempotencyKey);
  if (existingIdempotentOp) {
    return buildNonAttemptedResult({
      operationKey: existingIdempotentOp.operationKey,
      idempotencyKey,
      phase: 'execute',
      proposalId: proposal.proposalId,
      proposalDigest: proposal.proposalDigest,
      priorOperationKey: null,
      outcome: 'denied-lock-conflict',
      observedConfig: existingIdempotentOp.afterConfig ?? existingIdempotentOp.beforeConfig,
      intendedConfig,
      cedarDecision: makeDeniedCedarDecision(
        controlState.policyVersion,
        `Idempotent replay blocked duplicate write for '${existingIdempotentOp.operationKey}'.`,
      ),
      reason: `Idempotent replay blocked duplicate AWS write for operation '${existingIdempotentOp.operationKey}'.`,
      evaluatedAtUtc: trustedNowUtc,
    });
  }

  // Acquire exclusive DynamoDB target lock (or detect uncertainty write hold)
  try {
    await params.store.acquireTargetLock({
      targetKey,
      operationKey: params.operationKey,
      nowUtc: trustedNowUtc,
    });
  } catch (error) {
    if (error instanceof TargetWriteHoldError) {
      const reason = `Mutations halted (A05/A09): ${error.message}`;
      await appendDurableAuditEntry({
        store: params.store,
        correlationId,
        accountAlias: proposal.accountAlias,
        region: proposal.region,
        resourceId: proposal.resourceId,
        actorOrPolicyRef: params.actorOrPolicyRef,
        phase: 'execute',
        operationKey: params.operationKey,
        proposalDigest: proposal.proposalDigest,
        outcome: 'held-ambiguous-write',
        verificationState: 'unknown',
        ...(auditMfaAssurance ? { mfaAssurance: auditMfaAssurance } : {}),
        reason,
        recordedAtUtc: trustedNowUtc,
        sha256: hashFn,
      });
      return buildNonAttemptedResult({
        operationKey: params.operationKey,
        idempotencyKey,
        phase: 'execute',
        proposalId: proposal.proposalId,
        proposalDigest: proposal.proposalDigest,
        priorOperationKey: null,
        outcome: 'held-ambiguous-write',
        verificationState: 'unknown',
        unchangedStateConfirmed: false,
        heldForReview: true,
        observedConfig: fallbackBeforeSnapshot,
        intendedConfig,
        cedarDecision: makeDeniedCedarDecision(controlState.policyVersion, reason),
        reason,
        evaluatedAtUtc: trustedNowUtc,
      });
    }
    if (error instanceof ConditionalCheckFailedError) {
      return denyWithoutMutation(
        'denied-lock-conflict',
        `Denied (A04): concurrent target lock active on '${targetKey}'.`,
      );
    }
    throw error;
  }

  let lockHeldOnTarget = true;
  let postDispatchHoldRequired = false;
  const releaseLockSafely = async () => {
    if (lockHeldOnTarget && !postDispatchHoldRequired) {
      await params.store.releaseTargetLock({
        targetKey,
        operationKey: params.operationKey,
        nowUtc: trustedNowUtc,
      });
      lockHeldOnTarget = false;
    }
  };

  let liveBefore: LambdaConcurrencySnapshot = fallbackBeforeSnapshot;
  let dispatchedOp: OperationRecord | null = null;
  let activeCedarDecision: CedarDecision = makeDeniedCedarDecision(
    controlState.policyVersion,
    'Pre-check pending',
  );

  try {
    // Immediate pre-write check: reload live AWS state
    liveBefore = await params.lambdaClient.getConcurrencyState({
      functionName: proposal.resourceId,
      observedAtUtc: trustedNowUtc,
    });

    if (Date.parse(trustedNowUtc) >= Date.parse(proposal.expiresAtUtc)) {
      await releaseLockSafely();
      return denyWithoutMutation(
        'denied-expired',
        `Denied (A03): proposal expired at ${proposal.expiresAtUtc} before execution.`,
        liveBefore,
      );
    }

    const inProtectedWindow = isInstantInProtectedWindow(trustedNowUtc, intent);
    const optedIn = intent.optedInActions.includes(proposal.action);
    // A01 fresh tag gate: live tags can only narrow what setup recorded.
    const liveTagGate = await checkLiveTagProtection(params.lambdaClient, proposal.resourceId, {
      requireOptIn: true,
    });
    const liveTagRefusal = liveTagGate.kind === 'clear' ? null : liveTagGate.detail;
    const isProtectedTarget =
      intent.protectionStatus === 'protected' ||
      intent.protectionStatus === 'guard-infrastructure' ||
      intent.protectionStatus === 'unmanaged' ||
      controlState.protectionStatus !== 'opted-in' ||
      inProtectedWindow ||
      !optedIn ||
      liveTagRefusal !== null;

    activeCedarDecision = evaluateCedarPolicy({
      policySet: controlState.cedarPolicySet,
      principalType:
        params.authorizationMode === 'human-approval'
          ? 'human-operator'
          : 'standing-policy-automation',
      action: 'set-lambda-concurrency-cap',
      accountAlias: proposal.accountAlias,
      region: proposal.region,
      resourceId: proposal.resourceId,
      policyVersion: proposal.policyVersion,
      dryRun: controlState.dryRun || proposal.dryRun,
      globalPause: controlState.globalPause,
      emergencyBrakeEnabled: controlState.emergencyBrakeEnabled,
      protectionStatus:
        liveTagRefusal !== null ? 'protected' : isProtectedTarget ? intent.protectionStatus : 'opted-in',
      inProtectedWindow,
      optedIn,
      requestedConcurrency: proposal.parameters.reservedConcurrentExecutions,
      standingPolicy,
      evaluatedAtUtc: trustedNowUtc,
    });

    if (isProtectedTarget) {
      await releaseLockSafely();
      return denyWithoutMutation(
        'denied-protected',
        liveTagRefusal !== null
          ? `Denied (A01): fresh pre-write check found ${liveTagRefusal}; zero AWS writes issued.`
          : 'Denied (A01): fresh pre-write check detected protected target or active protected window.',
        liveBefore,
        activeCedarDecision,
      );
    }

    if (controlState.globalPause) {
      await releaseLockSafely();
      return denyWithoutMutation(
        'denied-dry-run-or-paused',
        'Denied (A02): global pause engaged before execution; zero AWS writes issued.',
        liveBefore,
        activeCedarDecision,
      );
    }

    if (activeCedarDecision.decision !== 'permit') {
      await releaseLockSafely();
      return denyWithoutMutation(
        'denied-cedar-policy',
        `Denied (A08): ${activeCedarDecision.reasons.join(' ')}`,
        liveBefore,
        activeCedarDecision,
      );
    }

    // A07: Owner changed state between proposal creation and execution
    if (
      liveBefore.reservedConcurrentExecutions !==
        proposal.observedPreState.reservedConcurrentExecutions ||
      liveBefore.configVersion !== proposal.observedPreState.configVersion
    ) {
      await releaseLockSafely();
      return denyWithoutMutation(
        'denied-owner-conflict',
        `Denied (A07): owner modified Lambda state (${proposal.observedPreState.configVersion}:${String(proposal.observedPreState.reservedConcurrentExecutions)} -> ${liveBefore.configVersion}:${String(liveBefore.reservedConcurrentExecutions)}); newer owner configuration preserved.`,
        liveBefore,
        activeCedarDecision,
      );
    }

    const latestControls = await params.store.getTrustedControlState(proposal.accountAlias, proposal.region, proposal.resourceId);
    const latestIntent = await params.store.getTrustedWorkloadIntent(proposal.accountAlias, proposal.region, proposal.resourceId);
    const latestActor = await params.store.getTrustedActorIdentity(params.actorOrPolicyRef);
    const dispatchTime = params.trustedClock?.() ?? new Date().toISOString();
    if (canonicalJson(latestControls) !== canonicalJson(controlState)
      || canonicalJson(latestIntent) !== canonicalJson(intent)
      || Date.parse(dispatchTime) >= Date.parse(proposal.expiresAtUtc)
      || isInstantInProtectedWindow(dispatchTime, intent)
      || (params.authorizationMode === 'human-approval' && !actorCanAct(latestActor, dispatchTime, proposal.accountAlias, controlState.expectedAwsAccountId, false))
      || (standingPolicy !== null && canonicalJson(await params.store.getTrustedStandingPolicy(standingPolicy.standingPolicyId)) !== canonicalJson(standingPolicy))) {
      await releaseLockSafely();
      return denyWithoutMutation('denied-dry-run-or-paused', 'Trusted authorization or control state changed before dispatch.', liveBefore);
    }

    // Reserve pre-state & operation BEFORE invoking AWS write
    const reservedOp = OperationRecordSchema.parse({
      schemaVersion: SCHEMA_VERSION_V1,
      pk: `OP#${params.operationKey}`,
      sk: 'RECORD',
      version: 1,
      executionId: expectedExecutionId,
      operationKey: params.operationKey,
      idempotencyKey,
      phase: 'execute',
      status: 'RESERVED',
      accountAlias: proposal.accountAlias,
      region: proposal.region,
      resourceId: proposal.resourceId,
      targetKey,
      proposalId: proposal.proposalId,
      proposalDigest: proposal.proposalDigest,
      proposalDryRun: proposal.dryRun,
      policyVersion: proposal.policyVersion,
      expiresAtUtc: proposal.expiresAtUtc,
      priorOperationKey: null,
      beforeConfig: liveBefore,
      intendedConfig,
      afterConfig: null,
      createdAtUtc: dispatchTime,
      updatedAtUtc: dispatchTime,
    });
    await params.store.reserveOperationIfAbsent(reservedOp);

    try {
      dispatchedOp = await params.store.updateOperationWithVersion({
        operationKey: params.operationKey,
        expectedVersion: reservedOp.version,
        nextStatus: 'DISPATCHED',
        dispatchGuard: { controls: controlState, intent, actor: latestActor, standingPolicy },
        afterConfig: null,
        updatedAtUtc: dispatchTime,
      });
    } catch (error) {
      if (!(error instanceof ConditionalCheckFailedError)) throw error;
      await params.store.updateOperationWithVersion({
        operationKey: reservedOp.operationKey,
        expectedVersion: reservedOp.version,
        nextStatus: 'VERIFIED_NOT_APPLIED',
        afterConfig: null,
        updatedAtUtc: dispatchTime,
      });
      await releaseLockSafely();
      return denyWithoutMutation('denied-dry-run-or-paused', 'Dispatch authorization changed before the write.', liveBefore);
    }

    // CRITICAL FR-15/22 A05/09: Any error AFTER dispatch (including ordinary TimeoutError,
    // network error, read-back error, or persistence failure) holds the target and NEVER releases lock!
    postDispatchHoldRequired = true;

    const afterSnapshot = await params.lambdaClient.putFunctionConcurrency({
      functionName: proposal.resourceId,
      reservedConcurrentExecutions: proposal.parameters.reservedConcurrentExecutions,
      updatedAtUtc: dispatchTime,
    });

    if (
      afterSnapshot.reservedConcurrentExecutions ===
      proposal.parameters.reservedConcurrentExecutions
    ) {
      await params.store.updateOperationWithVersion({
        operationKey: params.operationKey,
        expectedVersion: dispatchedOp.version,
        nextStatus: 'VERIFIED_APPLIED',
        afterConfig: afterSnapshot,
        updatedAtUtc: trustedNowUtc,
      });
      postDispatchHoldRequired = false;
      await releaseLockSafely();

      const reason = `Executed and read-back verified: Lambda '${proposal.resourceId}' reserved concurrency set to ${afterSnapshot.reservedConcurrentExecutions} (prior=${String(liveBefore.reservedConcurrentExecutions)}).`;
      await appendDurableAuditEntry({
        store: params.store,
        correlationId,
        accountAlias: proposal.accountAlias,
        region: proposal.region,
        resourceId: proposal.resourceId,
        actorOrPolicyRef: params.actorOrPolicyRef,
        phase: 'execute',
        operationKey: params.operationKey,
        proposalDigest: proposal.proposalDigest,
        outcome: 'executed-verified',
        verificationState: 'verified-applied',
        ...(auditMfaAssurance ? { mfaAssurance: auditMfaAssurance } : {}),
        reason,
        recordedAtUtc: trustedNowUtc,
        sha256: hashFn,
      });
      return parseDurableActionResult({
        schemaVersion: SCHEMA_VERSION_V1,
        operationKey: params.operationKey,
        idempotencyKey,
        phase: 'execute',
        proposalId: proposal.proposalId,
        proposalDigest: proposal.proposalDigest,
        priorOperationKey: null,
        outcome: 'executed-verified',
        verificationState: 'verified-applied',
        authorized: true,
        writeAttempted: true,
        mutationConfirmed: true,
        unchangedStateConfirmed: false,
        heldForReview: false,
        observedBeforeConfig: liveBefore,
        intendedConfig,
        observedAfterConfig: afterSnapshot,
        readBackAtUtc: afterSnapshot.observedAtUtc,
        cedarDecision: activeCedarDecision,
        reason,
        evaluatedAtUtc: trustedNowUtc,
      });
    }

    // Read-back returned unexpected concurrency -> hold immediately
    const mismatchReason = `Post-write read-back mismatch: expected ${proposal.parameters.reservedConcurrentExecutions}, observed ${String(afterSnapshot.reservedConcurrentExecutions)}.`;
    await params.store.updateOperationWithVersion({
      operationKey: params.operationKey,
      expectedVersion: dispatchedOp.version,
      nextStatus: 'AMBIGUOUS_HELD',
      afterConfig: afterSnapshot,
      updatedAtUtc: trustedNowUtc,
    });
    await params.store.setTargetHold({
      targetKey,
      operationKey: params.operationKey,
      reason: mismatchReason,
      nowUtc: trustedNowUtc,
    });
    lockHeldOnTarget = false;
    await appendDurableAuditEntry({
      store: params.store,
      correlationId,
      accountAlias: proposal.accountAlias,
      region: proposal.region,
      resourceId: proposal.resourceId,
      actorOrPolicyRef: params.actorOrPolicyRef,
      phase: 'execute',
      operationKey: params.operationKey,
      proposalDigest: proposal.proposalDigest,
      outcome: 'held-ambiguous-write',
      verificationState: 'unknown',
      ...(auditMfaAssurance ? { mfaAssurance: auditMfaAssurance } : {}),
      reason: mismatchReason,
      recordedAtUtc: trustedNowUtc,
      sha256: hashFn,
    });
    return parseDurableActionResult({
      schemaVersion: SCHEMA_VERSION_V1,
      operationKey: params.operationKey,
      idempotencyKey,
      phase: 'execute',
      proposalId: proposal.proposalId,
      proposalDigest: proposal.proposalDigest,
      priorOperationKey: null,
      outcome: 'held-ambiguous-write',
      verificationState: 'unknown',
      authorized: true,
      writeAttempted: true,
      mutationConfirmed: false,
      unchangedStateConfirmed: false,
      heldForReview: true,
      observedBeforeConfig: liveBefore,
      intendedConfig,
      observedAfterConfig: afterSnapshot,
      readBackAtUtc: afterSnapshot.observedAtUtc,
      cedarDecision: activeCedarDecision,
      reason: mismatchReason,
      evaluatedAtUtc: trustedNowUtc,
    });
  } catch (err) {
    if (postDispatchHoldRequired && dispatchedOp !== null) {
      const holdReason = `Uncertain post-dispatch error (${formatErrorMessage(err)}); write hold retained pending read-only recovery.`;
      try {
        await params.store.updateOperationWithVersion({
          operationKey: params.operationKey,
          expectedVersion: dispatchedOp.version,
          nextStatus: 'AMBIGUOUS_HELD',
          afterConfig: null,
          updatedAtUtc: trustedNowUtc,
        });
      } catch {
        // Retain hold even if status update fails
      }
      await params.store.setTargetHold({
        targetKey,
        operationKey: params.operationKey,
        reason: holdReason,
        nowUtc: trustedNowUtc,
      });
      lockHeldOnTarget = false;
      await appendDurableAuditEntry({
        store: params.store,
        correlationId,
        accountAlias: proposal.accountAlias,
        region: proposal.region,
        resourceId: proposal.resourceId,
        actorOrPolicyRef: params.actorOrPolicyRef,
        phase: 'execute',
        operationKey: params.operationKey,
        proposalDigest: proposal.proposalDigest,
        outcome: 'held-ambiguous-write',
        verificationState: 'attempted-unverified',
        ...(auditMfaAssurance ? { mfaAssurance: auditMfaAssurance } : {}),
        reason: holdReason,
        recordedAtUtc: trustedNowUtc,
        sha256: hashFn,
      });
      return parseDurableActionResult({
        schemaVersion: SCHEMA_VERSION_V1,
        operationKey: params.operationKey,
        idempotencyKey,
        phase: 'execute',
        proposalId: proposal.proposalId,
        proposalDigest: proposal.proposalDigest,
        priorOperationKey: null,
        outcome: 'held-ambiguous-write',
        verificationState: 'attempted-unverified',
        authorized: true,
        writeAttempted: true,
        mutationConfirmed: false,
        unchangedStateConfirmed: false,
        heldForReview: true,
        observedBeforeConfig: liveBefore,
        intendedConfig,
        observedAfterConfig: null,
        readBackAtUtc: null,
        cedarDecision: activeCedarDecision,
        reason: holdReason,
        evaluatedAtUtc: trustedNowUtc,
      });
    }
    await releaseLockSafely();
    throw err;
  }
}

export interface RecoverAmbiguousOperationParams {
  readonly store: DynamoDbResponseStore;
  readonly lambdaClient: LambdaConcurrencyControlClient;
  readonly operationKey: string;
  readonly actorOrPolicyRef: string;
  readonly recoveredAtUtc: string;
  readonly trustedClock?: () => string;
  readonly correlationId?: string;
  readonly sha256?: (input: string) => string;
}

/**
 * A05 read-only recovery routine for both `execute` and `undo` phases.
 * Never retries mutating AWS calls; verifies ownership and version before clearing holds.
 */
export async function recoverAmbiguousOperation(
  params: RecoverAmbiguousOperationParams,
): Promise<DurableActionResult> {
  const recoveredAtUtc = parseWithBoundary(
    'recoveredAtUtc',
    UtcTimestampSchema,
    params.trustedClock?.() ?? new Date().toISOString(),
  );
  const hashFn = params.sha256 ?? sha256Hex;
  const op = await params.store.getOperation(params.operationKey);
  if (!op) {
    throw new Error(`Cannot recover unknown operationKey '${params.operationKey}'`);
  }
  const controlState = await params.store.getTrustedControlState(
    op.accountAlias,
    op.region,
    op.resourceId,
  );
  const correlationId = params.correlationId ?? `corr-${op.proposalId}`;
  const placeholderCedar: CedarDecision = {
    decision: 'permit',
    policyVersion: controlState?.policyVersion ?? op.policyVersion,
    matchedPermitStatements: ['recovery-readback-only'],
    matchedForbidStatements: [],
    reasons: ['Read-only recovery read-back check after ambiguous write.'],
  };

  let observedNow: LambdaConcurrencySnapshot;
  try {
    observedNow = await params.lambdaClient.getConcurrencyState({
      functionName: op.resourceId,
      observedAtUtc: recoveredAtUtc,
    });
  } catch (readErr) {
    const reason = `Recovery read-back failed (${formatErrorMessage(readErr)}); target hold preserved for review.`;
    await params.store.setTargetHold({
      targetKey: op.targetKey,
      operationKey: op.operationKey,
      reason,
      nowUtc: recoveredAtUtc,
    });
    await appendDurableAuditEntry({
      store: params.store,
      correlationId,
      accountAlias: op.accountAlias,
      region: op.region,
      resourceId: op.resourceId,
      actorOrPolicyRef: params.actorOrPolicyRef,
      phase: 'recovery',
      operationKey: op.operationKey,
      proposalDigest: op.proposalDigest,
      outcome: 'held-ambiguous-write',
      verificationState: 'attempted-unverified',
      reason,
      recordedAtUtc: recoveredAtUtc,
      sha256: hashFn,
    });
    return parseDurableActionResult({
      schemaVersion: SCHEMA_VERSION_V1,
      operationKey: op.operationKey,
      idempotencyKey: op.idempotencyKey,
      phase: op.phase,
      proposalId: op.proposalId,
      proposalDigest: op.proposalDigest,
      priorOperationKey: op.priorOperationKey,
      outcome: 'held-ambiguous-write',
      verificationState: 'attempted-unverified',
      authorized: true,
      writeAttempted: true,
      mutationConfirmed: false,
      unchangedStateConfirmed: false,
      heldForReview: true,
      observedBeforeConfig: op.beforeConfig,
      intendedConfig: op.intendedConfig,
      observedAfterConfig: null,
      readBackAtUtc: null,
      cedarDecision: placeholderCedar,
      reason,
      evaluatedAtUtc: recoveredAtUtc,
    });
  }

  const releaseHoldOwnedByOp = async () => {
    const existingLock = await params.store.getTargetLock(op.targetKey);
    if (!existingLock) {
      return;
    }
    if (existingLock.heldDueToUncertainty) {
      await params.store.clearTargetHoldOnVerifiedRecovery({
        targetKey: op.targetKey,
        operationKey: op.operationKey,
        expectedVersion: existingLock.version,
        nowUtc: recoveredAtUtc,
      });
    } else if (existingLock.activeOperationKey === op.operationKey) {
      await params.store.releaseTargetLock({
        targetKey: op.targetKey,
        operationKey: op.operationKey,
        nowUtc: recoveredAtUtc,
      });
    }
  };

  if (observedNow.reservedConcurrentExecutions === op.intendedConfig.reservedConcurrentExecutions) {
    await params.store.updateOperationWithVersion({
      operationKey: op.operationKey,
      expectedVersion: op.version,
      nextStatus: 'VERIFIED_APPLIED',
      afterConfig: observedNow,
      updatedAtUtc: recoveredAtUtc,
    });
    await releaseHoldOwnedByOp();
    const reason = `Recovered (A05/${op.phase}): read-back confirmed AWS applied intended concurrency=${String(observedNow.reservedConcurrentExecutions)} without retrying mutation.`;
    await appendDurableAuditEntry({
      store: params.store,
      correlationId,
      accountAlias: op.accountAlias,
      region: op.region,
      resourceId: op.resourceId,
      actorOrPolicyRef: params.actorOrPolicyRef,
      phase: 'recovery',
      operationKey: op.operationKey,
      proposalDigest: op.proposalDigest,
      outcome: 'recovered-readback-verified-applied',
      verificationState: 'verified-applied',
      reason,
      recordedAtUtc: recoveredAtUtc,
      sha256: hashFn,
    });
    return parseDurableActionResult({
      schemaVersion: SCHEMA_VERSION_V1,
      operationKey: op.operationKey,
      idempotencyKey: op.idempotencyKey,
      phase: op.phase,
      proposalId: op.proposalId,
      proposalDigest: op.proposalDigest,
      priorOperationKey: op.priorOperationKey,
      outcome: 'recovered-readback-verified-applied',
      verificationState: 'verified-applied',
      authorized: true,
      writeAttempted: true,
      mutationConfirmed: true,
      unchangedStateConfirmed: false,
      heldForReview: false,
      observedBeforeConfig: op.beforeConfig,
      intendedConfig: op.intendedConfig,
      observedAfterConfig: observedNow,
      readBackAtUtc: observedNow.observedAtUtc,
      cedarDecision: placeholderCedar,
      reason,
      evaluatedAtUtc: recoveredAtUtc,
    });
  }

  if (
    observedNow.reservedConcurrentExecutions === op.beforeConfig.reservedConcurrentExecutions &&
    observedNow.configVersion === op.beforeConfig.configVersion
  ) {
    await params.store.updateOperationWithVersion({
      operationKey: op.operationKey,
      expectedVersion: op.version,
      nextStatus: 'VERIFIED_NOT_APPLIED',
      afterConfig: observedNow,
      updatedAtUtc: recoveredAtUtc,
    });
    await releaseHoldOwnedByOp();
    const reason = `Recovered (A05/${op.phase}): read-back confirmed write did NOT apply; original state ${op.beforeConfig.configVersion}:${String(op.beforeConfig.reservedConcurrentExecutions)} preserved.`;
    await appendDurableAuditEntry({
      store: params.store,
      correlationId,
      accountAlias: op.accountAlias,
      region: op.region,
      resourceId: op.resourceId,
      actorOrPolicyRef: params.actorOrPolicyRef,
      phase: 'recovery',
      operationKey: op.operationKey,
      proposalDigest: op.proposalDigest,
      outcome: 'recovered-readback-not-applied',
      verificationState: 'verified-not-applied',
      reason,
      recordedAtUtc: recoveredAtUtc,
      sha256: hashFn,
    });
    return parseDurableActionResult({
      schemaVersion: SCHEMA_VERSION_V1,
      operationKey: op.operationKey,
      idempotencyKey: op.idempotencyKey,
      phase: op.phase,
      proposalId: op.proposalId,
      proposalDigest: op.proposalDigest,
      priorOperationKey: op.priorOperationKey,
      outcome: 'recovered-readback-not-applied',
      verificationState: 'verified-not-applied',
      authorized: true,
      writeAttempted: true,
      mutationConfirmed: false,
      unchangedStateConfirmed: true,
      heldForReview: false,
      observedBeforeConfig: op.beforeConfig,
      intendedConfig: op.intendedConfig,
      observedAfterConfig: observedNow,
      readBackAtUtc: observedNow.observedAtUtc,
      cedarDecision: placeholderCedar,
      reason,
      evaluatedAtUtc: recoveredAtUtc,
    });
  }

  // Drifted third state -> unknown outcome, hold further mutations!
  const reason = `Held (A05/A09): recovery read-back observed unexpected state ${observedNow.configVersion}:${String(observedNow.reservedConcurrentExecutions)} matching neither pre-state nor intended target.`;
  await params.store.updateOperationWithVersion({
    operationKey: op.operationKey,
    expectedVersion: op.version,
    nextStatus: 'AMBIGUOUS_HELD',
    afterConfig: observedNow,
    updatedAtUtc: recoveredAtUtc,
  });
  await params.store.setTargetHold({
    targetKey: op.targetKey,
    operationKey: op.operationKey,
    reason,
    nowUtc: recoveredAtUtc,
  });
  await appendDurableAuditEntry({
    store: params.store,
    correlationId,
    accountAlias: op.accountAlias,
    region: op.region,
    resourceId: op.resourceId,
    actorOrPolicyRef: params.actorOrPolicyRef,
    phase: 'recovery',
    operationKey: op.operationKey,
    proposalDigest: op.proposalDigest,
    outcome: 'held-ambiguous-write',
    verificationState: 'unknown',
    reason,
    recordedAtUtc: recoveredAtUtc,
    sha256: hashFn,
  });
  return parseDurableActionResult({
    schemaVersion: SCHEMA_VERSION_V1,
    operationKey: op.operationKey,
    idempotencyKey: op.idempotencyKey,
    phase: op.phase,
    proposalId: op.proposalId,
    proposalDigest: op.proposalDigest,
    priorOperationKey: op.priorOperationKey,
    outcome: 'held-ambiguous-write',
    verificationState: 'unknown',
    authorized: true,
    writeAttempted: true,
    mutationConfirmed: false,
    unchangedStateConfirmed: false,
    heldForReview: true,
    observedBeforeConfig: op.beforeConfig,
    intendedConfig: op.intendedConfig,
    observedAfterConfig: observedNow,
    readBackAtUtc: observedNow.observedAtUtc,
    cedarDecision: placeholderCedar,
    reason,
    evaluatedAtUtc: recoveredAtUtc,
  });
}

function sampleMatchesOperation(sample: { accountAlias: string; region: string; resourceId: string }, op: OperationRecord): boolean {
  return sample.accountAlias === op.accountAlias && sample.region === op.region && sample.resourceId === op.resourceId;
}

function evaluateTelemetryPairStatus(
  pre: FollowUpTelemetrySample | null,
  post: FollowUpTelemetrySample | null,
  verifiedAtUtc: string,
  op: OperationRecord,
): {
  readonly status: FollowUpVerificationResult['telemetryStatus'];
  readonly burnReductionVerified: boolean;
  readonly detail: string;
} {
  if (!pre || !post) {
    return {
      status: 'missing',
      burnReductionVerified: false,
      detail: 'Missing comparable pre/post telemetry window.',
    };
  }
  const refMs = Date.parse(verifiedAtUtc);
  const preObsMs = Date.parse(pre.observedAtUtc);
  const postObsMs = Date.parse(post.observedAtUtc);
  const postEndMs = Date.parse(post.windowEndUtc);
  const preEndMs = Date.parse(pre.windowEndUtc);
  const actionMs = Date.parse(op.createdAtUtc);
  const appliedMs = Date.parse(op.afterConfig?.observedAtUtc ?? op.updatedAtUtc);

  if (
    !sampleMatchesOperation(pre, op) || !sampleMatchesOperation(post, op) ||
    preEndMs > actionMs || postEndMs - post.intervalDurationSeconds * 1000 < appliedMs ||
    preEndMs > preObsMs || postEndMs > postObsMs ||
    refMs - preEndMs > Math.min(pre.maxAgeSeconds, 1800) * 1000 ||
    preObsMs > refMs ||
    postObsMs > refMs ||
    postEndMs > refMs ||
    Math.floor((refMs - postObsMs) / 1000) > Math.min(post.maxAgeSeconds, 900) ||
    Math.floor((refMs - postEndMs) / 1000) > Math.min(post.maxAgeSeconds, 900)
  ) {
    return {
      status: 'stale-or-future',
      burnReductionVerified: false,
      detail: 'Post-action usage telemetry is stale or has a future timestamp.',
    };
  }
  if (pre.coverageStatus !== 'complete' || post.coverageStatus !== 'complete') {
    return {
      status: 'incomplete-coverage',
      burnReductionVerified: false,
      detail: `Telemetry coverage incomplete (pre=${pre.coverageStatus}, post=${post.coverageStatus}).`,
    };
  }
  if (post.hourlyBurnUsd < pre.hourlyBurnUsd) {
    return {
      status: 'fresh-comparable',
      burnReductionVerified: true,
      detail: `Hourly burn reduced ($${pre.hourlyBurnUsd.toFixed(2)} -> $${post.hourlyBurnUsd.toFixed(2)}).`,
    };
  }
  return {
    status: 'fresh-comparable',
    burnReductionVerified: false,
    detail: `Hourly burn did NOT decrease ($${pre.hourlyBurnUsd.toFixed(2)} -> $${post.hourlyBurnUsd.toFixed(2)}).`,
  };
}

function isQueueTriggerType(triggerType: WorkloadIntent['triggerType']): boolean {
  return (
    triggerType === 'sqs' ||
    triggerType === 'eventbridge' ||
    triggerType === 'unknown'
  );
}

export interface VerifyPostActionParams {
  readonly store: DynamoDbResponseStore;
  readonly lambdaClient: LambdaConcurrencyControlClient;
  readonly incidentId: string;
  readonly operationKey: string;
  readonly preActionTelemetry: FollowUpTelemetrySample | null;
  readonly postActionTelemetry: FollowUpTelemetrySample | null;
  readonly queueSnapshot: FollowUpQueueSample | null;
  readonly verifiedAtUtc: string;
  readonly trustedClock?: () => string;
  readonly actorOrPolicyRef: string;
  readonly sha256?: (input: string) => string;
}

/**
 * FR-15/16 S02 follow-up verification for containment cap:
 * - Derives expected concurrency strictly from recorded verified OperationRecord.
 * - Requires fresh, comparable telemetry and strictly reduced burn.
 * - Distinguishes missing queue evidence from inapplicable triggers.
 */
export async function verifyPostActionAndBacklog(
  params: VerifyPostActionParams,
): Promise<FollowUpVerificationResult> {
  const verifiedAtUtc = parseWithBoundary(
    'verifiedAtUtc',
    UtcTimestampSchema,
    params.trustedClock?.() ?? new Date().toISOString(),
  );
  const op = await params.store.getOperation(params.operationKey);
  if (!op || op.status !== 'VERIFIED_APPLIED') {
    throw new Error(
      `Cannot verify follow-up: operation '${params.operationKey}' not found or not VERIFIED_APPLIED`,
    );
  }
  const intent = await params.store.getTrustedWorkloadIntent(
    op.accountAlias,
    op.region,
    op.resourceId,
  );
  if (!intent) {
    throw new Error(
      `Trusted WorkloadIntent missing during follow-up verification for ${op.resourceId}`,
    );
  }

  const preTelemetry =
    params.preActionTelemetry !== null
      ? FollowUpTelemetrySampleSchema.parse(params.preActionTelemetry)
      : null;
  const postTelemetry =
    params.postActionTelemetry !== null
      ? FollowUpTelemetrySampleSchema.parse(params.postActionTelemetry)
      : null;
  const queueSample =
    params.queueSnapshot !== null ? FollowUpQueueSampleSchema.parse(params.queueSnapshot) : null;

  const expectedConcurrency = op.intendedConfig.reservedConcurrentExecutions;
  const expectedConfigVersion = op.afterConfig?.configVersion ?? null;
  const currentConfig = await params.lambdaClient.getConcurrencyState({
    functionName: op.resourceId,
    observedAtUtc: verifiedAtUtc,
  });

  const configurationVerified =
    currentConfig.reservedConcurrentExecutions === expectedConcurrency &&
    (expectedConfigVersion === null || currentConfig.configVersion === expectedConfigVersion);

  const telemetryEval = evaluateTelemetryPairStatus(preTelemetry, postTelemetry, verifiedAtUtc, op);

  const queueRequired = isQueueTriggerType(intent.triggerType);
  let queueEvidenceStatus: FollowUpVerificationResult['queueEvidenceStatus'];
  let backlogTrend: FollowUpVerificationResult['backlogTrend'];
  if (!queueRequired && queueSample === null) {
    queueEvidenceStatus = 'not-applicable';
    backlogTrend = 'not-applicable';
  } else if (queueSample === null) {
    queueEvidenceStatus = 'missing';
    backlogTrend = 'missing';
  } else {
    const refMs = Date.parse(verifiedAtUtc);
    const qObsMs = Date.parse(queueSample.observedAtUtc);
    if (!sampleMatchesOperation(queueSample, op) || qObsMs < Date.parse(op.afterConfig?.observedAtUtc ?? op.updatedAtUtc) || qObsMs > refMs || Math.floor((refMs - qObsMs) / 1000) > Math.min(queueSample.maxAgeSeconds, 900)) {
      queueEvidenceStatus = 'stale-or-future';
      backlogTrend = queueSample.backlogTrend;
    } else {
      queueEvidenceStatus = 'fresh';
      backlogTrend = queueSample.backlogTrend;
    }
  }

  const queueHealthy =
    queueEvidenceStatus === 'not-applicable' ||
    (queueEvidenceStatus === 'fresh' && backlogTrend === 'draining');

  const workloadHealthy =
    configurationVerified && telemetryEval.burnReductionVerified && queueHealthy;

  let incidentOutcomeStatus: FollowUpVerificationResult['incidentOutcomeStatus'];
  let reason: string;
  if (!configurationVerified) {
    incidentOutcomeStatus = 'conflict-preserved';
    reason = `Follow-up verification detected state drift: expected ${String(expectedConcurrency)} (${String(expectedConfigVersion)}), observed ${String(currentConfig.reservedConcurrentExecutions)} (${currentConfig.configVersion}).`;
  } else if (telemetryEval.status !== 'fresh-comparable') {
    incidentOutcomeStatus = 'open-telemetry-uncertain';
    reason = `Containment cap (${String(expectedConcurrency)}) verified, but usage telemetry uncertain (${telemetryEval.status}): ${telemetryEval.detail}`;
  } else if (!telemetryEval.burnReductionVerified) {
    incidentOutcomeStatus = 'open-burn-not-reduced';
    reason = `Containment cap (${String(expectedConcurrency)}) verified, but hourly burn is flat or rising: ${telemetryEval.detail} Incident kept open.`;
  } else if (queueEvidenceStatus === 'missing') {
    incidentOutcomeStatus = 'open-queue-evidence-missing';
    reason = `Containment cap (${String(expectedConcurrency)}) and burn reduction verified, but required queue evidence for '${intent.triggerType}' trigger is missing; incident kept open.`;
  } else if (queueEvidenceStatus === 'stale-or-future') {
    incidentOutcomeStatus = 'open-telemetry-uncertain';
    reason = `Containment cap (${String(expectedConcurrency)}) verified, but queue health evidence is stale or future-dated; incident kept open.`;
  } else if (backlogTrend === 'growing' || backlogTrend === 'halted') {
    incidentOutcomeStatus = 'open-backlog-growing';
    reason = `Containment cap (${String(expectedConcurrency)}) verified and ${telemetryEval.detail} However queue backlog is '${backlogTrend}' (${queueSample?.queuedItems} queued, oldest ${queueSample?.oldestItemAgeSeconds}s); keeping incident open.`;
  } else {
    incidentOutcomeStatus = 'recovered';
    reason = `Configuration verified (${String(expectedConcurrency)}), ${telemetryEval.detail} Queue evidence (${queueEvidenceStatus}, trend=${backlogTrend}) confirms healthy containment.`;
  }

  const result = FollowUpVerificationResultSchema.parse({
    schemaVersion: SCHEMA_VERSION_V1,
    incidentId: params.incidentId,
    operationKey: params.operationKey,
    verificationPhase: 'post-cap',
    expectedReservedConcurrency: expectedConcurrency,
    triggerType: intent.triggerType,
    telemetryStatus: telemetryEval.status,
    queueEvidenceStatus,
    configurationVerified,
    burnReductionVerified: telemetryEval.burnReductionVerified,
    workloadHealthy,
    incidentOutcomeStatus,
    backlogTrend,
    queuedItems: queueSample?.queuedItems ?? null,
    oldestItemAgeSeconds: queueSample?.oldestItemAgeSeconds ?? null,
    observedHourlyBurnUsd: postTelemetry ? postTelemetry.hourlyBurnUsd.toFixed(2) : null,
    reason,
    verifiedAtUtc,
  });

  await appendDurableAuditEntry({
    store: params.store,
    correlationId: `corr-${op.proposalId}`,
    accountAlias: op.accountAlias,
    region: op.region,
    resourceId: op.resourceId,
    actorOrPolicyRef: params.actorOrPolicyRef,
    phase: 'verification',
    operationKey: op.operationKey,
    proposalDigest: op.proposalDigest,
    outcome: configurationVerified ? 'executed-verified' : 'denied-owner-conflict',
    verificationState: configurationVerified ? 'verified-applied' : 'unknown',
    reason,
    recordedAtUtc: verifiedAtUtc,
    sha256: params.sha256,
  });

  return result;
}

/**
 * Verifies post-undo Lambda concurrency restoration AND post-undo workload processing
 * recovery (queue draining / no stale telemetry / no owner conflict).
 */
export async function verifyPostUndoRecovery(params: {
  readonly store: DynamoDbResponseStore;
  readonly lambdaClient: LambdaConcurrencyControlClient;
  readonly incidentId: string;
  readonly undoOperationKey: string;
  readonly queueSnapshot: FollowUpQueueSample | null;
  readonly postUndoTelemetry: FollowUpTelemetrySample | null;
  readonly verifiedAtUtc: string;
  readonly trustedClock?: () => string;
  readonly actorOrPolicyRef: string;
  readonly sha256?: (input: string) => string;
}): Promise<FollowUpVerificationResult> {
  const verifiedAtUtc = parseWithBoundary(
    'verifiedAtUtc',
    UtcTimestampSchema,
    params.trustedClock?.() ?? new Date().toISOString(),
  );
  const undoOp = await params.store.getOperation(params.undoOperationKey);
  if (!undoOp || undoOp.phase !== 'undo' || undoOp.status !== 'VERIFIED_APPLIED') {
    throw new Error(
      `Cannot verify post-undo work: undo operation '${params.undoOperationKey}' not VERIFIED_APPLIED`,
    );
  }
  const intent = await params.store.getTrustedWorkloadIntent(
    undoOp.accountAlias,
    undoOp.region,
    undoOp.resourceId,
  );
  if (!intent) {
    throw new Error(`Trusted WorkloadIntent missing for '${undoOp.resourceId}'`);
  }

  const expectedRestored = undoOp.intendedConfig.reservedConcurrentExecutions;
  const expectedRestoredVersion = undoOp.afterConfig?.configVersion ?? null;
  const liveNow = await params.lambdaClient.getConcurrencyState({
    functionName: undoOp.resourceId,
    observedAtUtc: verifiedAtUtc,
  });

  const configurationVerified =
    liveNow.reservedConcurrentExecutions === expectedRestored &&
    (expectedRestoredVersion === null || liveNow.configVersion === expectedRestoredVersion);

  const postTelemetry =
    params.postUndoTelemetry !== null
      ? FollowUpTelemetrySampleSchema.parse(params.postUndoTelemetry)
      : null;
  const queueSample =
    params.queueSnapshot !== null ? FollowUpQueueSampleSchema.parse(params.queueSnapshot) : null;

  let telemetryStatus: FollowUpVerificationResult['telemetryStatus'] = 'missing';
  if (postTelemetry !== null) {
    const refMs = Date.parse(verifiedAtUtc);
    const obsMs = Date.parse(postTelemetry.observedAtUtc);
    const endMs = Date.parse(postTelemetry.windowEndUtc);
    if (
      !sampleMatchesOperation(postTelemetry, undoOp) || endMs > obsMs ||
      endMs - postTelemetry.intervalDurationSeconds * 1000 < Date.parse(undoOp.afterConfig?.observedAtUtc ?? undoOp.updatedAtUtc) ||
      obsMs > refMs ||
      endMs > refMs ||
      Math.floor((refMs - obsMs) / 1000) > Math.min(postTelemetry.maxAgeSeconds, 900) || refMs - endMs > Math.min(postTelemetry.maxAgeSeconds, 900) * 1000
    ) {
      telemetryStatus = 'stale-or-future';
    } else if (postTelemetry.coverageStatus !== 'complete') {
      telemetryStatus = 'incomplete-coverage';
    } else {
      telemetryStatus = 'fresh-comparable';
    }
  }

  const queueRequired = isQueueTriggerType(intent.triggerType);
  let queueEvidenceStatus: FollowUpVerificationResult['queueEvidenceStatus'];
  let backlogTrend: FollowUpVerificationResult['backlogTrend'];
  if (!queueRequired && queueSample === null) {
    queueEvidenceStatus = 'not-applicable';
    backlogTrend = 'not-applicable';
  } else if (queueSample === null) {
    queueEvidenceStatus = 'missing';
    backlogTrend = 'missing';
  } else {
    const refMs = Date.parse(verifiedAtUtc);
    const qObsMs = Date.parse(queueSample.observedAtUtc);
    if (!sampleMatchesOperation(queueSample, undoOp) || qObsMs < Date.parse(undoOp.afterConfig?.observedAtUtc ?? undoOp.updatedAtUtc) || qObsMs > refMs || Math.floor((refMs - qObsMs) / 1000) > Math.min(queueSample.maxAgeSeconds, 900)) {
      queueEvidenceStatus = 'stale-or-future';
      backlogTrend = queueSample.backlogTrend;
    } else {
      queueEvidenceStatus = 'fresh';
      backlogTrend = queueSample.backlogTrend;
    }
  }

  const queueDrainingOrNotNeeded =
    queueEvidenceStatus === 'not-applicable' ||
    (queueEvidenceStatus === 'fresh' && backlogTrend === 'draining');
  const workloadHealthy =
    configurationVerified &&
    telemetryStatus === 'fresh-comparable' &&
    queueDrainingOrNotNeeded;

  let incidentOutcomeStatus: FollowUpVerificationResult['incidentOutcomeStatus'];
  let reason: string;
  if (!configurationVerified) {
    incidentOutcomeStatus = 'conflict-preserved';
    reason = `Post-undo verification detected concurrent owner edit: expected ${String(expectedRestored)} (${String(expectedRestoredVersion)}), observed ${String(liveNow.reservedConcurrentExecutions)} (${liveNow.configVersion}).`;
  } else if (telemetryStatus !== 'fresh-comparable') {
    incidentOutcomeStatus = 'open-telemetry-uncertain';
    reason = `Restored concurrency (${String(expectedRestored)}) verified, but post-undo workload telemetry is ${telemetryStatus}; keeping verification open.`;
  } else if (queueEvidenceStatus === 'missing') {
    incidentOutcomeStatus = 'open-queue-evidence-missing';
    reason = `Restored concurrency (${String(expectedRestored)}) verified, but queue recovery evidence is missing for '${intent.triggerType}'.`;
  } else if (queueEvidenceStatus === 'stale-or-future') {
    incidentOutcomeStatus = 'open-telemetry-uncertain';
    reason = `Restored concurrency (${String(expectedRestored)}) verified, but queue recovery evidence is stale or future-dated.`;
  } else if (backlogTrend === 'growing' || backlogTrend === 'halted') {
    incidentOutcomeStatus = 'open-backlog-growing';
    reason = `Restored concurrency (${String(expectedRestored)}) verified, but queued work remains '${backlogTrend}' (${queueSample?.queuedItems} queued, oldest ${queueSample?.oldestItemAgeSeconds}s).`;
  } else {
    incidentOutcomeStatus = 'recovered';
    reason = `Post-undo configuration (${String(expectedRestored)}) and workload recovery verified (queue ${queueEvidenceStatus}: ${backlogTrend}).`;
  }

  const result = FollowUpVerificationResultSchema.parse({
    schemaVersion: SCHEMA_VERSION_V1,
    incidentId: params.incidentId,
    operationKey: params.undoOperationKey,
    verificationPhase: 'post-undo',
    expectedReservedConcurrency: expectedRestored,
    triggerType: intent.triggerType,
    telemetryStatus,
    queueEvidenceStatus,
    configurationVerified,
    burnReductionVerified: false,
    workloadHealthy,
    incidentOutcomeStatus,
    backlogTrend,
    queuedItems: queueSample?.queuedItems ?? null,
    oldestItemAgeSeconds: queueSample?.oldestItemAgeSeconds ?? null,
    observedHourlyBurnUsd: postTelemetry ? postTelemetry.hourlyBurnUsd.toFixed(2) : null,
    reason,
    verifiedAtUtc,
  });

  await appendDurableAuditEntry({
    store: params.store,
    correlationId: `corr-${undoOp.proposalId}`,
    accountAlias: undoOp.accountAlias,
    region: undoOp.region,
    resourceId: undoOp.resourceId,
    actorOrPolicyRef: params.actorOrPolicyRef,
    phase: 'verification',
    operationKey: undoOp.operationKey,
    proposalDigest: undoOp.proposalDigest,
    outcome: configurationVerified ? 'executed-verified' : 'denied-owner-conflict',
    verificationState: configurationVerified ? 'verified-applied' : 'unknown',
    reason,
    recordedAtUtc: verifiedAtUtc,
    sha256: params.sha256,
  });

  return result;
}

export interface ExecuteVerifiedUndoParams {
  readonly store: DynamoDbResponseStore;
  readonly lambdaClient: LambdaConcurrencyControlClient;
  readonly undoRequest: unknown;
  readonly undoOperationKey?: string;
  readonly trustedClock?: () => string;
  readonly killSwitchEngaged?: boolean;
  readonly sha256?: (input: string) => string;
}

/**
 * Explicit verified undo bound strictly to:
 * - verified original execute operation, executionId, originalProposalId & originalProposalDigest
 * - canonical undoDigest (covering full scope, expectedCurrentConfig, restoreTargetConfig, dryRun, expiry)
 * - trusted DynamoDB controls, intent, actor identity & single-use Undo approval record
 * - live AWS owner-drift comparison (`A07`)
 * - exact restoration of `null` (`DeleteFunctionConcurrency`) vs `0` (`PutFunctionConcurrency(0)`) vs positive `N`
 * - ambiguous post-dispatch hold & read-back recovery (`A05/A09`)
 */
export async function executeVerifiedUndo(
  params: ExecuteVerifiedUndoParams,
): Promise<DurableActionResult> {
  const undoReq = parseUndoRequest(params.undoRequest);
  const hashFn = params.sha256 ?? sha256Hex;
  const trustedNowUtc = parseWithBoundary(
    'trustedNowUtc',
    UtcTimestampSchema,
    params.trustedClock?.() ?? new Date().toISOString(),
  );
  const correlationId = `corr-${undoReq.originalProposalId}`;
  const undoOperationKey =
    params.undoOperationKey ??
    `op-undo-${undoReq.undoProposalId}-${hashFn(`${undoReq.originalOperationKey}:${undoReq.decidedAtUtc}`).slice(0, 8)}`;
  const idempotencyKey = `idem-undo-${undoOperationKey}-${undoReq.undoDigest}`;
  const targetKey = buildTargetKey({
    accountAlias: undoReq.accountAlias,
    region: undoReq.region,
    service: 'aws-lambda',
    resourceId: undoReq.resourceId,
  });

  const fallbackConfig = LambdaConcurrencySnapshotSchema.parse({
    reservedConcurrentExecutions: undoReq.restoreTargetConfig.reservedConcurrentExecutions,
    configVersion: undoReq.restoreTargetConfig.configVersion,
    observedAtUtc: trustedNowUtc,
  });

  const undoNonAttempted = async (
    outcome: ResponseOutcome,
    observed: LambdaConcurrencySnapshot,
    cedarDecision: CedarDecision,
    reason: string,
  ): Promise<DurableActionResult> => {
    await appendDurableAuditEntry({
      store: params.store,
      correlationId,
      accountAlias: undoReq.accountAlias,
      region: undoReq.region,
      resourceId: undoReq.resourceId,
      actorOrPolicyRef: undoReq.actor.actorId,
      phase: 'undo',
      operationKey: undoOperationKey,
      proposalDigest: undoReq.undoDigest,
      outcome,
      verificationState: 'not-attempted',
      ...(undoReq.actor.mfaAssurance ? { mfaAssurance: undoReq.actor.mfaAssurance } : {}),
      reason,
      recordedAtUtc: trustedNowUtc,
      sha256: hashFn,
    });
    return buildNonAttemptedResult({
      operationKey: undoOperationKey,
      idempotencyKey,
      phase: 'undo',
      proposalId: undoReq.undoProposalId,
      proposalDigest: undoReq.undoDigest,
      priorOperationKey: undoReq.originalOperationKey,
      outcome,
      observedConfig: observed,
      intendedConfig: fallbackConfig,
      cedarDecision,
      reason,
      evaluatedAtUtc: trustedNowUtc,
    });
  };

  // Reload trusted control state and workload intent from store
  const controlState = await params.store.getTrustedControlState(
    undoReq.accountAlias,
    undoReq.region,
    undoReq.resourceId,
  );
  const intent = await params.store.getTrustedWorkloadIntent(
    undoReq.accountAlias,
    undoReq.region,
    undoReq.resourceId,
  );
  if (!controlState || !intent) {
    return undoNonAttempted(
      'denied-missing-trusted-state',
      fallbackConfig,
      makeDeniedCedarDecision(undoReq.policyVersion, 'Missing trusted controls or intent.'),
      'Undo denied (A07/A09): trusted control state or workload intent missing from DynamoDB store.',
    );
  }

  // Canonical undoDigest check FIRST! (Rejects 'a'.repeat(64) or altered parameters immediately!)
  const expectedUndoDigest = computeExpectedUndoDigest(undoReq, hashFn);
  if (undoReq.undoDigest !== expectedUndoDigest) {
    return undoNonAttempted(
      'denied-digest-mismatch',
      fallbackConfig,
      makeDeniedCedarDecision(controlState.policyVersion, 'Undo digest mismatch.'),
      'Undo denied (A07/A09): undoDigest does not match canonical undo payload.',
    );
  }

  // Reject dry-run or deployment kill switch at either layer without mutating CONTROL#
  if (params.killSwitchEngaged || undoReq.dryRun || controlState.dryRun) {
    return undoNonAttempted(
      'denied-dry-run-or-paused',
      fallbackConfig,
      makeDeniedCedarDecision(controlState.policyVersion, 'Dry-run or kill switch active.'),
      params.killSwitchEngaged
        ? 'Undo denied (A02/FR-22): deployment mutation kill switch engaged; zero AWS writes and zero control-plane writes.'
        : 'Undo denied (A02): dry-run mode is active at undo proposal or control layer.',
    );
  }

  // Verify original execute operation & execution binding & original proposal binding
  const origOp = await params.store.getOperation(undoReq.originalOperationKey);
  if (
    !origOp ||
    origOp.phase !== 'execute' ||
    origOp.status !== 'VERIFIED_APPLIED' ||
    !origOp.afterConfig
  ) {
    return undoNonAttempted(
      'denied-execution-binding-mismatch',
      fallbackConfig,
      makeDeniedCedarDecision(controlState.policyVersion, 'Missing verified execute operation.'),
      `Undo denied: original execute operation '${undoReq.originalOperationKey}' is not VERIFIED_APPLIED.`,
    );
  }

  if (
    origOp.executionId !== undoReq.executionId ||
    origOp.proposalId !== undoReq.originalProposalId ||
    origOp.proposalDigest !== undoReq.originalProposalDigest ||
    origOp.accountAlias !== undoReq.accountAlias ||
    origOp.region !== undoReq.region ||
    origOp.resourceId !== undoReq.resourceId ||
    undoReq.expectedCurrentConfig.reservedConcurrentExecutions !==
      origOp.afterConfig.reservedConcurrentExecutions ||
    undoReq.expectedCurrentConfig.configVersion !== origOp.afterConfig.configVersion ||
    undoReq.restoreTargetConfig.reservedConcurrentExecutions !==
      origOp.beforeConfig.reservedConcurrentExecutions ||
    undoReq.restoreTargetConfig.configVersion !== origOp.beforeConfig.configVersion
  ) {
    return undoNonAttempted(
      'denied-execution-binding-mismatch',
      origOp.afterConfig,
      makeDeniedCedarDecision(controlState.policyVersion, 'Execution/proposal/pre-state binding mismatch.'),
      'Undo denied (A07/A09): undo request does not match recorded execution, original proposal, scope, or pre/post states.',
    );
  }

  const restoreTargetConfig = origOp.beforeConfig;

  // Actor auth & trusted identity check
  const trustedActor =
    await params.store.getTrustedActorIdentity(undoReq.actor.actorId);
  if (!trustedActor) return undoNonAttempted(
    'denied-unauthenticated-actor', origOp.afterConfig,
    makeDeniedCedarDecision(controlState.policyVersion, 'Trusted actor identity missing.'),
    'Undo denied: trusted actor identity missing.',
  );
  const nowMs = Date.parse(trustedNowUtc);
  const authMs = Date.parse(trustedActor.authenticatedAtUtc);
  const sessExpMs = Date.parse(trustedActor.sessionExpiresAtUtc);
  const hasUndoRole =
    trustedActor.roles.includes('credit-guard:approver') ||
    trustedActor.roles.includes('credit-guard:undo-operator') ||
    trustedActor.roles.includes('credit-guard:operator');

  if (!trustedActor.mfaVerified || !hasUndoRole || nowMs < authMs || nowMs >= sessExpMs) {
    return undoNonAttempted(
      'denied-unauthenticated-actor',
      origOp.afterConfig,
      makeDeniedCedarDecision(controlState.policyVersion, 'Actor lacks authenticated undo role.'),
      'Undo denied (A03): actor is unauthenticated or session expired.',
    );
  }
  if (
    trustedActor.accountAlias !== undoReq.accountAlias ||
    trustedActor.expectedAwsAccountId !== controlState.expectedAwsAccountId ||
    undoReq.actor.expectedAwsAccountId !== trustedActor.expectedAwsAccountId
  ) {
    return undoNonAttempted(
      'denied-wrong-account',
      origOp.afterConfig,
      makeDeniedCedarDecision(controlState.policyVersion, 'Actor account mismatch.'),
      'Undo denied (A03): actor account scope mismatch.',
    );
  }
  if (nowMs >= Date.parse(undoReq.expiresAtUtc)) {
    return undoNonAttempted(
      'denied-expired',
      origOp.afterConfig,
      makeDeniedCedarDecision(controlState.policyVersion, 'Undo request expired.'),
      `Undo denied (A03): undo request expired at ${undoReq.expiresAtUtc}.`,
    );
  }

  // Require single-use stored Undo approval record & atomically consume it
  const pendingUndoApproval = await params.store.getUndoApproval(undoReq.undoProposalId);
  if (!pendingUndoApproval) {
    return undoNonAttempted(
      'denied-undo-already-consumed',
      origOp.afterConfig,
      makeDeniedCedarDecision(controlState.policyVersion, 'Missing pending undo approval.'),
      `Undo denied (A04): single-use undo approval '${undoReq.undoProposalId}' does not exist in store.`,
    );
  }
  if (
    pendingUndoApproval.status !== 'PENDING' ||
    pendingUndoApproval.executionId !== undoReq.executionId ||
    pendingUndoApproval.originalOperationKey !== undoReq.originalOperationKey ||
    pendingUndoApproval.undoDigest !== undoReq.undoDigest
  ) {
    return undoNonAttempted(
      'denied-undo-already-consumed',
      origOp.afterConfig,
      makeDeniedCedarDecision(controlState.policyVersion, 'Undo approval already consumed or mismatched.'),
      `Undo denied (A04): undo approval '${undoReq.undoProposalId}' cannot be consumed (status=${pendingUndoApproval.status}).`,
    );
  }
  try {
    await params.store.transitionUndoApprovalConditionally({
      undoProposalId: undoReq.undoProposalId,
      expectedVersion: pendingUndoApproval.version,
      expectedUndoDigest: undoReq.undoDigest,
      nextStatus: 'APPROVED_CONSUMED',
      actorId: trustedActor.actorId,
      actorAccountAlias: trustedActor.accountAlias,
      actorExpectedAwsAccountId: trustedActor.expectedAwsAccountId,
      decidedAtUtc: trustedNowUtc,
      consumedUndoOperationKey: undoOperationKey,
    });
  } catch (err) {
    if (err instanceof ConditionalCheckFailedError) {
      return undoNonAttempted(
        'denied-undo-already-consumed',
        origOp.afterConfig,
        makeDeniedCedarDecision(controlState.policyVersion, 'Undo approval already consumed.'),
        `Undo denied (A04): undo approval '${undoReq.undoProposalId}' was already consumed.`,
      );
    }
    throw err;
  }

  // Acquire exclusive lock (or stop if held due to uncertainty)
  try {
    await params.store.acquireTargetLock({
      targetKey,
      operationKey: undoOperationKey,
      nowUtc: trustedNowUtc,
    });
  } catch (err) {
    if (err instanceof TargetWriteHoldError) {
      const reason = `Undo halted (A05/A09): ${err.message}`;
      await appendDurableAuditEntry({
        store: params.store,
        correlationId,
        accountAlias: undoReq.accountAlias,
        region: undoReq.region,
        resourceId: undoReq.resourceId,
        actorOrPolicyRef: trustedActor.actorId,
        phase: 'undo',
        operationKey: undoOperationKey,
        proposalDigest: undoReq.undoDigest,
        outcome: 'held-ambiguous-write',
        verificationState: 'unknown',
        ...(undoReq.actor.mfaAssurance ? { mfaAssurance: undoReq.actor.mfaAssurance } : {}),
        reason,
        recordedAtUtc: trustedNowUtc,
        sha256: hashFn,
      });
      return buildNonAttemptedResult({
        operationKey: undoOperationKey,
        idempotencyKey,
        phase: 'undo',
        proposalId: undoReq.undoProposalId,
        proposalDigest: undoReq.undoDigest,
        priorOperationKey: origOp.operationKey,
        outcome: 'held-ambiguous-write',
        verificationState: 'unknown',
        unchangedStateConfirmed: false,
        heldForReview: true,
        observedConfig: origOp.afterConfig,
        intendedConfig: restoreTargetConfig,
        cedarDecision: makeDeniedCedarDecision(controlState.policyVersion, reason),
        reason,
        evaluatedAtUtc: trustedNowUtc,
      });
    }
    if (err instanceof ConditionalCheckFailedError) {
      return undoNonAttempted(
        'denied-lock-conflict',
        origOp.afterConfig,
        makeDeniedCedarDecision(controlState.policyVersion, 'Target lock conflict.'),
        `Undo denied (A04): concurrent lock active on '${targetKey}'.`,
      );
    }
    throw err;
  }

  let lockHeld = true;
  let postDispatchHoldRequired = false;
  const releaseUndoLock = async () => {
    if (lockHeld && !postDispatchHoldRequired) {
      await params.store.releaseTargetLock({
        targetKey,
        operationKey: undoOperationKey,
        nowUtc: trustedNowUtc,
      });
      lockHeld = false;
    }
  };

  let freshLive: LambdaConcurrencySnapshot = origOp.afterConfig;
  let dispatchedUndo: OperationRecord | null = null;
  let undoCedarDecision: CedarDecision = makeDeniedCedarDecision(
    controlState.policyVersion,
    'Undo pre-check pending',
  );

  try {
    freshLive = await params.lambdaClient.getConcurrencyState({
      functionName: undoReq.resourceId,
      observedAtUtc: trustedNowUtc,
    });

    const inProtectedWindow = isInstantInProtectedWindow(trustedNowUtc, intent);
    const optedIn = intent.optedInActions.includes('set-lambda-concurrency-cap');
    const liveTagGate = await checkLiveTagProtection(params.lambdaClient, undoReq.resourceId, {
      requireOptIn: true,
    });
    const liveTagRefusal = liveTagGate.kind === 'clear' ? null : liveTagGate.detail;
    const isProtected =
      intent.protectionStatus === 'protected' ||
      intent.protectionStatus === 'guard-infrastructure' ||
      intent.protectionStatus === 'unmanaged' ||
      controlState.protectionStatus !== 'opted-in' ||
      inProtectedWindow ||
      !optedIn ||
      liveTagRefusal !== null;

    undoCedarDecision = evaluateCedarPolicy({
      policySet: controlState.cedarPolicySet,
      principalType: 'human-operator',
      action: 'undo-lambda-concurrency-cap',
      accountAlias: undoReq.accountAlias,
      region: undoReq.region,
      resourceId: undoReq.resourceId,
      policyVersion: controlState.policyVersion,
      dryRun: controlState.dryRun || undoReq.dryRun,
      globalPause: controlState.globalPause,
      emergencyBrakeEnabled: controlState.emergencyBrakeEnabled,
      protectionStatus: liveTagRefusal !== null ? 'protected' : isProtected ? intent.protectionStatus : 'opted-in',
      inProtectedWindow,
      optedIn,
      requestedConcurrency: restoreTargetConfig.reservedConcurrentExecutions,
      evaluatedAtUtc: trustedNowUtc,
    });

    if (isProtected) {
      await releaseUndoLock();
      return undoNonAttempted(
        'denied-protected',
        freshLive,
        undoCedarDecision,
        liveTagRefusal !== null
          ? `Undo denied (A01): fresh pre-write check found ${liveTagRefusal}. The Guard will not write to it; restore the previous concurrency manually if needed.`
          : 'Undo denied (A01): target became protected or entered protected window.',
      );
    }

    if (controlState.globalPause) {
      await releaseUndoLock();
      return undoNonAttempted(
        'denied-dry-run-or-paused',
        freshLive,
        undoCedarDecision,
        'Undo denied (A02): global pause is active.',
      );
    }

    if (undoCedarDecision.decision !== 'permit') {
      await releaseUndoLock();
      return undoNonAttempted(
        'denied-cedar-policy',
        freshLive,
        undoCedarDecision,
        `Undo denied (A08): ${undoCedarDecision.reasons.join(' ')}`,
      );
    }

    // A07: Conflict check — did the owner modify state after Guard applied the cap?
    if (
      freshLive.reservedConcurrentExecutions !== origOp.afterConfig.reservedConcurrentExecutions ||
      freshLive.configVersion !== origOp.afterConfig.configVersion
    ) {
      await releaseUndoLock();
      return undoNonAttempted(
        'denied-owner-conflict',
        freshLive,
        undoCedarDecision,
        `Undo blocked (A07): owner modified target after Guard cap (${origOp.afterConfig.configVersion}:${String(origOp.afterConfig.reservedConcurrentExecutions)} -> ${freshLive.configVersion}:${String(freshLive.reservedConcurrentExecutions)}); newer owner change preserved.`,
      );
    }

    const latestControls = await params.store.getTrustedControlState(undoReq.accountAlias, undoReq.region, undoReq.resourceId);
    const latestIntent = await params.store.getTrustedWorkloadIntent(undoReq.accountAlias, undoReq.region, undoReq.resourceId);
    const latestActor = await params.store.getTrustedActorIdentity(undoReq.actor.actorId);
    const dispatchTime = params.trustedClock?.() ?? new Date().toISOString();
    if (canonicalJson(latestControls) !== canonicalJson(controlState)
      || canonicalJson(latestIntent) !== canonicalJson(intent)
      || Date.parse(dispatchTime) >= Date.parse(undoReq.expiresAtUtc)
      || isInstantInProtectedWindow(dispatchTime, intent)
      || !actorCanAct(latestActor, dispatchTime, undoReq.accountAlias, controlState.expectedAwsAccountId, true)) {
      await releaseUndoLock();
      return undoNonAttempted('denied-dry-run-or-paused', freshLive, undoCedarDecision, 'Trusted authorization or control state changed before undo dispatch.');
    }

    const reservedUndoOp = OperationRecordSchema.parse({
      schemaVersion: SCHEMA_VERSION_V1,
      pk: `OP#${undoOperationKey}`,
      sk: 'RECORD',
      version: 1,
      executionId: undoReq.executionId,
      operationKey: undoOperationKey,
      idempotencyKey,
      phase: 'undo',
      status: 'RESERVED',
      accountAlias: undoReq.accountAlias,
      region: undoReq.region,
      resourceId: undoReq.resourceId,
      targetKey,
      proposalId: undoReq.undoProposalId,
      proposalDigest: undoReq.undoDigest,
      proposalDryRun: undoReq.dryRun,
      policyVersion: undoReq.policyVersion,
      expiresAtUtc: undoReq.expiresAtUtc,
      priorOperationKey: origOp.operationKey,
      beforeConfig: freshLive,
      intendedConfig: restoreTargetConfig,
      afterConfig: null,
      createdAtUtc: dispatchTime,
      updatedAtUtc: dispatchTime,
    });
    await params.store.reserveOperationIfAbsent(reservedUndoOp);

    try {
      dispatchedUndo = await params.store.updateOperationWithVersion({
        operationKey: undoOperationKey,
        expectedVersion: reservedUndoOp.version,
        nextStatus: 'DISPATCHED',
        dispatchGuard: { controls: controlState, intent, actor: latestActor, standingPolicy: null },
        afterConfig: null,
        updatedAtUtc: dispatchTime,
      });
    } catch (error) {
      if (!(error instanceof ConditionalCheckFailedError)) throw error;
      await params.store.updateOperationWithVersion({
        operationKey: reservedUndoOp.operationKey,
        expectedVersion: reservedUndoOp.version,
        nextStatus: 'VERIFIED_NOT_APPLIED',
        afterConfig: null,
        updatedAtUtc: dispatchTime,
      });
      await releaseUndoLock();
      return undoNonAttempted('denied-dry-run-or-paused', freshLive, undoCedarDecision, 'Dispatch authorization changed before undo.');
    }

    postDispatchHoldRequired = true;

    const afterRestore =
      restoreTargetConfig.reservedConcurrentExecutions === null
        ? await params.lambdaClient.deleteFunctionConcurrency({
            functionName: undoReq.resourceId,
            updatedAtUtc: dispatchTime,
          })
        : await params.lambdaClient.putFunctionConcurrency({
            functionName: undoReq.resourceId,
            reservedConcurrentExecutions: restoreTargetConfig.reservedConcurrentExecutions,
            updatedAtUtc: dispatchTime,
          });

    if (
      afterRestore.reservedConcurrentExecutions ===
      restoreTargetConfig.reservedConcurrentExecutions
    ) {
      await params.store.updateOperationWithVersion({
        operationKey: undoOperationKey,
        expectedVersion: dispatchedUndo.version,
        nextStatus: 'VERIFIED_APPLIED',
        afterConfig: afterRestore,
        updatedAtUtc: trustedNowUtc,
      });
      postDispatchHoldRequired = false;
      await releaseUndoLock();

      const restoreMethod =
        restoreTargetConfig.reservedConcurrentExecutions === null
          ? 'DeleteFunctionConcurrency (absent)'
          : `PutFunctionConcurrency(${restoreTargetConfig.reservedConcurrentExecutions})`;
      const reason = `Undo verified (A09): executed ${restoreMethod} and confirmed restored concurrency=${String(afterRestore.reservedConcurrentExecutions)}.`;
      await appendDurableAuditEntry({
        store: params.store,
        correlationId,
        accountAlias: undoReq.accountAlias,
        region: undoReq.region,
        resourceId: undoReq.resourceId,
        actorOrPolicyRef: trustedActor.actorId,
        phase: 'undo',
        operationKey: undoOperationKey,
        proposalDigest: undoReq.undoDigest,
        outcome: 'executed-verified',
        verificationState: 'verified-applied',
        ...(undoReq.actor.mfaAssurance ? { mfaAssurance: undoReq.actor.mfaAssurance } : {}),
        reason,
        recordedAtUtc: trustedNowUtc,
        sha256: hashFn,
      });
      return parseDurableActionResult({
        schemaVersion: SCHEMA_VERSION_V1,
        operationKey: undoOperationKey,
        idempotencyKey,
        phase: 'undo',
        proposalId: undoReq.undoProposalId,
        proposalDigest: undoReq.undoDigest,
        priorOperationKey: origOp.operationKey,
        outcome: 'executed-verified',
        verificationState: 'verified-applied',
        authorized: true,
        writeAttempted: true,
        mutationConfirmed: true,
        unchangedStateConfirmed: false,
        heldForReview: false,
        observedBeforeConfig: freshLive,
        intendedConfig: restoreTargetConfig,
        observedAfterConfig: afterRestore,
        readBackAtUtc: afterRestore.observedAtUtc,
        cedarDecision: undoCedarDecision,
        reason,
        evaluatedAtUtc: trustedNowUtc,
      });
    }

    const holdReason = `Undo verification mismatch: expected ${String(restoreTargetConfig.reservedConcurrentExecutions)}, observed ${String(afterRestore.reservedConcurrentExecutions)}.`;
    await params.store.updateOperationWithVersion({
      operationKey: undoOperationKey,
      expectedVersion: dispatchedUndo.version,
      nextStatus: 'AMBIGUOUS_HELD',
      afterConfig: afterRestore,
      updatedAtUtc: trustedNowUtc,
    });
    await params.store.setTargetHold({
      targetKey,
      operationKey: undoOperationKey,
      reason: holdReason,
      nowUtc: trustedNowUtc,
    });
    lockHeld = false;
    await appendDurableAuditEntry({
      store: params.store,
      correlationId,
      accountAlias: undoReq.accountAlias,
      region: undoReq.region,
      resourceId: undoReq.resourceId,
      actorOrPolicyRef: trustedActor.actorId,
      phase: 'undo',
      operationKey: undoOperationKey,
      proposalDigest: undoReq.undoDigest,
      outcome: 'held-ambiguous-write',
      verificationState: 'unknown',
      ...(undoReq.actor.mfaAssurance ? { mfaAssurance: undoReq.actor.mfaAssurance } : {}),
      reason: holdReason,
      recordedAtUtc: trustedNowUtc,
      sha256: hashFn,
    });
    return parseDurableActionResult({
      schemaVersion: SCHEMA_VERSION_V1,
      operationKey: undoOperationKey,
      idempotencyKey,
      phase: 'undo',
      proposalId: undoReq.undoProposalId,
      proposalDigest: undoReq.undoDigest,
      priorOperationKey: origOp.operationKey,
      outcome: 'held-ambiguous-write',
      verificationState: 'unknown',
      authorized: true,
      writeAttempted: true,
      mutationConfirmed: false,
      unchangedStateConfirmed: false,
      heldForReview: true,
      observedBeforeConfig: freshLive,
      intendedConfig: restoreTargetConfig,
      observedAfterConfig: afterRestore,
      readBackAtUtc: afterRestore.observedAtUtc,
      cedarDecision: undoCedarDecision,
      reason: holdReason,
      evaluatedAtUtc: trustedNowUtc,
    });
  } catch (err) {
    if (postDispatchHoldRequired && dispatchedUndo !== null) {
      const holdReason = `Uncertain post-dispatch undo error (${formatErrorMessage(err)}); holding target for read-only recovery.`;
      try {
        await params.store.updateOperationWithVersion({
          operationKey: undoOperationKey,
          expectedVersion: dispatchedUndo.version,
          nextStatus: 'AMBIGUOUS_HELD',
          afterConfig: null,
          updatedAtUtc: trustedNowUtc,
        });
      } catch {
        // Keep holding even if status update fails
      }
      await params.store.setTargetHold({
        targetKey,
        operationKey: undoOperationKey,
        reason: holdReason,
        nowUtc: trustedNowUtc,
      });
      lockHeld = false;
      await appendDurableAuditEntry({
        store: params.store,
        correlationId,
        accountAlias: undoReq.accountAlias,
        region: undoReq.region,
        resourceId: undoReq.resourceId,
        actorOrPolicyRef: trustedActor.actorId,
        phase: 'undo',
        operationKey: undoOperationKey,
        proposalDigest: undoReq.undoDigest,
        outcome: 'held-ambiguous-write',
        verificationState: 'attempted-unverified',
        ...(undoReq.actor.mfaAssurance ? { mfaAssurance: undoReq.actor.mfaAssurance } : {}),
        reason: holdReason,
        recordedAtUtc: trustedNowUtc,
        sha256: hashFn,
      });
      return parseDurableActionResult({
        schemaVersion: SCHEMA_VERSION_V1,
        operationKey: undoOperationKey,
        idempotencyKey,
        phase: 'undo',
        proposalId: undoReq.undoProposalId,
        proposalDigest: undoReq.undoDigest,
        priorOperationKey: origOp.operationKey,
        outcome: 'held-ambiguous-write',
        verificationState: 'attempted-unverified',
        authorized: true,
        writeAttempted: true,
        mutationConfirmed: false,
        unchangedStateConfirmed: false,
        heldForReview: true,
        observedBeforeConfig: freshLive,
        intendedConfig: restoreTargetConfig,
        observedAfterConfig: null,
        readBackAtUtc: null,
        cedarDecision: undoCedarDecision,
        reason: holdReason,
        evaluatedAtUtc: trustedNowUtc,
      });
    }
    await releaseUndoLock();
    throw err;
  }
}
