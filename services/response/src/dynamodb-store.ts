import {
  canonicalJson,
  ApprovalOutboxRecordSchema,
  AuthenticatedActorSchema,
  DurableApprovalRecordSchema,
  DurableAuditEntrySchema,
  DurableUndoApprovalRecordSchema,
  OperationRecordSchema,
  parseResponseControlState,
  parseWorkloadIntent,
  StandingPolicySchema,
  StepFunctionsExecutionSnapshotSchema,
  TargetLockRecordSchema,
  type ApprovalOutboxRecord,
  type AuthenticatedActor,
  type DurableApprovalRecord,
  type DurableAuditEntry,
  type DurableUndoApprovalRecord,
  type OperationRecord,
  type ResponseControlState,
  type StandingPolicy,
  type StepFunctionsExecutionSnapshot,
  type TargetLockRecord,
  type WorkloadIntent,
} from '@credit-guard/contracts';

export const GENESIS_AUDIT_DIGEST = '0'.repeat(64);

export class ConditionalCheckFailedError extends Error {
  public readonly code = 'ConditionalCheckFailedException';
  public readonly operation: string;

  public constructor(operation: string, message: string) {
    super(message);
    this.name = 'ConditionalCheckFailedError';
    this.operation = operation;
  }
}

export class TargetWriteHoldError extends Error {
  public readonly code = 'TargetHeldDueToUncertainty';
  public readonly targetKey: string;

  public constructor(targetKey: string, reason: string) {
    super(`Target '${targetKey}' is held for review: ${reason}`);
    this.name = 'TargetWriteHoldError';
    this.targetKey = targetKey;
  }
}

export function buildTargetKey(params: {
  readonly accountAlias: string;
  readonly region: string;
  readonly service: 'aws-lambda';
  readonly resourceId: string;
}): string {
  return `${params.accountAlias}::${params.region}::${params.service}::${params.resourceId}`;
}

export interface DynamoDbResponseStore {
  // Trusted policy, control, intent, identity, and private callback token storage
  putTrustedControlState(state: ResponseControlState): Promise<void>;
  getTrustedControlState(
    accountAlias: string,
    region: string,
    resourceId: string,
  ): Promise<ResponseControlState | null>;
  putTrustedWorkloadIntent(intent: WorkloadIntent): Promise<void>;
  getTrustedWorkloadIntent(
    accountAlias: string,
    region: string,
    resourceId: string,
  ): Promise<WorkloadIntent | null>;
  putTrustedStandingPolicy(policy: StandingPolicy): Promise<void>;
  getTrustedStandingPolicy(standingPolicyId: string): Promise<StandingPolicy | null>;
  putTrustedActorIdentity(actor: AuthenticatedActor): Promise<void>;
  getTrustedActorIdentity(actorId: string): Promise<AuthenticatedActor | null>;

  putPrivateCallbackTokenDigest(executionId: string, taskTokenDigest: string): Promise<void>;
  verifyPrivateCallbackTokenDigest(executionId: string, taskTokenDigest: string): Promise<boolean>;
  revokePrivateCallbackToken(executionId: string): Promise<void>;

  putApprovalIfAbsent(record: DurableApprovalRecord): Promise<void>;
  getApproval(proposalId: string): Promise<DurableApprovalRecord | null>;
  transitionApprovalAndEnqueueOutbox(params: {
    readonly proposalId: string;
    readonly expectedVersion: number;
    readonly expectedDigest: string;
    readonly expectedExecutionId: string | null;
    readonly nextStatus: 'APPROVED_CONSUMED' | 'DECLINED' | 'EXPIRED';
    readonly actorId: string | null;
    readonly actorAccountAlias: string | null;
    readonly actorExpectedAwsAccountId: string | null;
    readonly decision: 'approve' | 'decline' | null;
    readonly decidedAtUtc: string | null;
    readonly consumedOperationKey: string | null;
    readonly outboxItem: ApprovalOutboxRecord;
  }): Promise<{
    readonly approval: DurableApprovalRecord;
    readonly outboxItem: ApprovalOutboxRecord;
  }>;
  getOutboxItem(outboxId: string): Promise<ApprovalOutboxRecord | null>;
  listPendingOutboxItems(proposalId: string): Promise<readonly ApprovalOutboxRecord[]>;
  markOutboxDeliveredConditionally(
    outboxId: string,
    expectedVersion: number,
    deliveredAtUtc: string,
  ): Promise<ApprovalOutboxRecord>;

  putUndoApprovalIfAbsent(record: DurableUndoApprovalRecord): Promise<void>;
  getUndoApproval(undoProposalId: string): Promise<DurableUndoApprovalRecord | null>;
  transitionUndoApprovalConditionally(params: {
    readonly undoProposalId: string;
    readonly expectedVersion: number;
    readonly expectedUndoDigest: string;
    readonly nextStatus: 'APPROVED_CONSUMED' | 'DECLINED' | 'EXPIRED';
    readonly actorId: string | null;
    readonly actorAccountAlias: string | null;
    readonly actorExpectedAwsAccountId: string | null;
    readonly decidedAtUtc: string | null;
    readonly consumedUndoOperationKey: string | null;
  }): Promise<DurableUndoApprovalRecord>;

  getTargetLock(targetKey: string): Promise<TargetLockRecord | null>;
  acquireTargetLock(params: {
    readonly targetKey: string;
    readonly operationKey: string;
    readonly nowUtc: string;
  }): Promise<TargetLockRecord>;
  releaseTargetLock(params: {
    readonly targetKey: string;
    readonly operationKey: string;
    readonly nowUtc: string;
  }): Promise<TargetLockRecord>;
  setTargetHold(params: {
    readonly targetKey: string;
    readonly operationKey: string;
    readonly reason: string;
    readonly nowUtc: string;
  }): Promise<TargetLockRecord>;
  clearTargetHoldOnVerifiedRecovery(params: {
    readonly targetKey: string;
    readonly operationKey: string;
    readonly expectedVersion: number;
    readonly nowUtc: string;
  }): Promise<TargetLockRecord>;

  reserveOperationIfAbsent(record: OperationRecord): Promise<void>;
  getOperation(operationKey: string): Promise<OperationRecord | null>;
  getOperationByIdempotencyKey(idempotencyKey: string): Promise<OperationRecord | null>;
  updateOperationWithVersion(params: {
    readonly operationKey: string;
    readonly expectedVersion: number;
    readonly nextStatus: OperationRecord['status'];
    readonly afterConfig: OperationRecord['afterConfig'];
    readonly updatedAtUtc: string;
    readonly dispatchGuard?: {
      readonly controls: ResponseControlState;
      readonly intent: WorkloadIntent;
      readonly actor: AuthenticatedActor | null;
      readonly standingPolicy: StandingPolicy | null;
    };
  }): Promise<OperationRecord>;

  appendAuditEntryIfNextSequence(entry: DurableAuditEntry): Promise<void>;
  listAuditEntries(scope?: {
    readonly accountAlias?: string;
    readonly region?: string;
    readonly resourceId?: string;
  }): Promise<readonly DurableAuditEntry[]>;

  saveExecutionSnapshotIfVersion(
    snapshot: StepFunctionsExecutionSnapshot,
    expectedVersion: number | null,
  ): Promise<void>;
  getExecutionSnapshot(executionId: string): Promise<StepFunctionsExecutionSnapshot | null>;
}

/**
 * Simulated offline DynamoDB store implementing exact AWS DynamoDB conditional
 * write semantics (`attribute_not_exists`, optimistic `version`, atomic approval +
 * outbox transactions, target locks, write-hold ownership, trusted policy/intent/control
 * persistence, private callback token digests, and hash-chained sequence appends).
 */
export class InMemoryDynamoDbResponseStore implements DynamoDbResponseStore {
  private readonly trustedControls = new Map<string, ResponseControlState>();
  private readonly trustedIntents = new Map<string, WorkloadIntent>();
  private readonly trustedStandingPolicies = new Map<string, StandingPolicy>();
  private readonly trustedActors = new Map<string, AuthenticatedActor>();
  private readonly callbackTokenVault = new Map<string, string>();

  private readonly approvals = new Map<string, DurableApprovalRecord>();
  private readonly undoApprovals = new Map<string, DurableUndoApprovalRecord>();
  private readonly outbox = new Map<string, ApprovalOutboxRecord>();
  private readonly locks = new Map<string, TargetLockRecord>();
  private readonly operations = new Map<string, OperationRecord>();
  private readonly idempotencyIndex = new Map<string, string>();
  private readonly auditEntries: DurableAuditEntry[] = [];
  private readonly executions = new Map<string, StepFunctionsExecutionSnapshot>();

  public async putTrustedControlState(state: ResponseControlState): Promise<void> {
    const parsed = parseResponseControlState(state);
    const key = buildTargetKey({
      accountAlias: parsed.accountAlias,
      region: parsed.region,
      service: 'aws-lambda',
      resourceId: parsed.resourceId,
    });
    this.trustedControls.set(key, parsed);
    for (const sp of parsed.standingPolicies) {
      this.trustedStandingPolicies.set(sp.standingPolicyId, StandingPolicySchema.parse(sp));
    }
  }

  public async getTrustedControlState(
    accountAlias: string,
    region: string,
    resourceId: string,
  ): Promise<ResponseControlState | null> {
    const key = buildTargetKey({ accountAlias, region, service: 'aws-lambda', resourceId });
    return this.trustedControls.get(key) ?? null;
  }

  public async putTrustedWorkloadIntent(intent: WorkloadIntent): Promise<void> {
    const parsed = parseWorkloadIntent(intent);
    const key = buildTargetKey({
      accountAlias: parsed.accountAlias,
      region: parsed.region,
      service: 'aws-lambda',
      resourceId: parsed.resourceId,
    });
    this.trustedIntents.set(key, parsed);
  }

  public async getTrustedWorkloadIntent(
    accountAlias: string,
    region: string,
    resourceId: string,
  ): Promise<WorkloadIntent | null> {
    const key = buildTargetKey({ accountAlias, region, service: 'aws-lambda', resourceId });
    return this.trustedIntents.get(key) ?? null;
  }

  public async putTrustedStandingPolicy(policy: StandingPolicy): Promise<void> {
    const parsed = StandingPolicySchema.parse(policy);
    this.trustedStandingPolicies.set(parsed.standingPolicyId, parsed);
  }

  public async getTrustedStandingPolicy(standingPolicyId: string): Promise<StandingPolicy | null> {
    return this.trustedStandingPolicies.get(standingPolicyId) ?? null;
  }

  public async putTrustedActorIdentity(actor: AuthenticatedActor): Promise<void> {
    const parsed = AuthenticatedActorSchema.parse(actor);
    this.trustedActors.set(parsed.actorId, parsed);
  }

  public async getTrustedActorIdentity(actorId: string): Promise<AuthenticatedActor | null> {
    return this.trustedActors.get(actorId) ?? null;
  }

  public async putPrivateCallbackTokenDigest(
    executionId: string,
    taskTokenDigest: string,
  ): Promise<void> {
    if (this.callbackTokenVault.has(executionId)) {
      throw new ConditionalCheckFailedError(
        'putPrivateCallbackTokenDigest',
        `Callback token already issued for execution '${executionId}'`,
      );
    }
    this.callbackTokenVault.set(executionId, taskTokenDigest);
  }

  public async verifyPrivateCallbackTokenDigest(
    executionId: string,
    taskTokenDigest: string,
  ): Promise<boolean> {
    const expected = this.callbackTokenVault.get(executionId);
    return expected !== undefined && expected === taskTokenDigest;
  }

  public async revokePrivateCallbackToken(executionId: string): Promise<void> {
    this.callbackTokenVault.delete(executionId);
  }

  public async putApprovalIfAbsent(record: DurableApprovalRecord): Promise<void> {
    const parsed = DurableApprovalRecordSchema.parse(record);
    if (this.approvals.has(parsed.proposalId)) {
      throw new ConditionalCheckFailedError(
        'putApprovalIfAbsent',
        `Approval record for '${parsed.proposalId}' already exists`,
      );
    }
    this.approvals.set(parsed.proposalId, parsed);
  }

  public async getApproval(proposalId: string): Promise<DurableApprovalRecord | null> {
    return this.approvals.get(proposalId) ?? null;
  }

  public async transitionApprovalAndEnqueueOutbox(params: {
    readonly proposalId: string;
    readonly expectedVersion: number;
    readonly expectedDigest: string;
    readonly expectedExecutionId: string | null;
    readonly nextStatus: 'APPROVED_CONSUMED' | 'DECLINED' | 'EXPIRED';
    readonly actorId: string | null;
    readonly actorAccountAlias: string | null;
    readonly actorExpectedAwsAccountId: string | null;
    readonly decision: 'approve' | 'decline' | null;
    readonly decidedAtUtc: string | null;
    readonly consumedOperationKey: string | null;
    readonly outboxItem: ApprovalOutboxRecord;
  }): Promise<{
    readonly approval: DurableApprovalRecord;
    readonly outboxItem: ApprovalOutboxRecord;
  }> {
    const current = this.approvals.get(params.proposalId);
    if (!current) {
      throw new ConditionalCheckFailedError(
        'transitionApprovalAndEnqueueOutbox',
        `Approval record '${params.proposalId}' not found`,
      );
    }
    if (current.version !== params.expectedVersion) {
      throw new ConditionalCheckFailedError(
        'transitionApprovalAndEnqueueOutbox',
        `Optimistic version mismatch for '${params.proposalId}': expected ${params.expectedVersion}, got ${current.version}`,
      );
    }
    if (current.status !== 'PENDING') {
      throw new ConditionalCheckFailedError(
        'transitionApprovalAndEnqueueOutbox',
        `Approval '${params.proposalId}' already finalized as '${current.status}'`,
      );
    }
    if (current.proposalDigest !== params.expectedDigest) {
      throw new ConditionalCheckFailedError(
        'transitionApprovalAndEnqueueOutbox',
        `Approval digest mismatch for '${params.proposalId}'`,
      );
    }
    if (current.executionId !== params.expectedExecutionId) {
      throw new ConditionalCheckFailedError(
        'transitionApprovalAndEnqueueOutbox',
        `Execution binding mismatch for '${params.proposalId}'`,
      );
    }
    const parsedOutbox = ApprovalOutboxRecordSchema.parse(params.outboxItem);
    if (this.outbox.has(parsedOutbox.outboxId)) {
      throw new ConditionalCheckFailedError(
        'transitionApprovalAndEnqueueOutbox',
        `Outbox item '${parsedOutbox.outboxId}' already exists`,
      );
    }

    const updated = DurableApprovalRecordSchema.parse({
      ...current,
      version: current.version + 1,
      status: params.nextStatus,
      actorId: params.actorId,
      actorAccountAlias: params.actorAccountAlias,
      actorExpectedAwsAccountId: params.actorExpectedAwsAccountId,
      decision: params.decision,
      decidedAtUtc: params.decidedAtUtc,
      consumedOperationKey: params.consumedOperationKey,
    });

    this.approvals.set(params.proposalId, updated);
    this.outbox.set(parsedOutbox.outboxId, parsedOutbox);
    return { approval: updated, outboxItem: parsedOutbox };
  }

  public async getOutboxItem(outboxId: string): Promise<ApprovalOutboxRecord | null> {
    return this.outbox.get(outboxId) ?? null;
  }

  public async listPendingOutboxItems(proposalId: string): Promise<readonly ApprovalOutboxRecord[]> {
    return [...this.outbox.values()].filter(
      (item) => item.proposalId === proposalId && item.deliveryStatus === 'PENDING_CALLBACK',
    );
  }

  public async markOutboxDeliveredConditionally(
    outboxId: string,
    expectedVersion: number,
    deliveredAtUtc: string,
  ): Promise<ApprovalOutboxRecord> {
    const existing = this.outbox.get(outboxId);
    if (!existing) {
      throw new ConditionalCheckFailedError(
        'markOutboxDeliveredConditionally',
        `Outbox item '${outboxId}' not found`,
      );
    }
    if (existing.version !== expectedVersion || existing.deliveryStatus !== 'PENDING_CALLBACK') {
      throw new ConditionalCheckFailedError(
        'markOutboxDeliveredConditionally',
        `Outbox '${outboxId}' cannot transition from status=${existing.deliveryStatus} v=${existing.version}`,
      );
    }
    const updated = ApprovalOutboxRecordSchema.parse({
      ...existing,
      version: existing.version + 1,
      deliveryStatus: 'DELIVERED',
      attemptCount: existing.attemptCount + 1,
      deliveredAtUtc,
    });
    this.outbox.set(outboxId, updated);
    return updated;
  }

  public async putUndoApprovalIfAbsent(record: DurableUndoApprovalRecord): Promise<void> {
    const parsed = DurableUndoApprovalRecordSchema.parse(record);
    if (this.undoApprovals.has(parsed.undoProposalId)) {
      throw new ConditionalCheckFailedError(
        'putUndoApprovalIfAbsent',
        `Undo approval '${parsed.undoProposalId}' already exists`,
      );
    }
    this.undoApprovals.set(parsed.undoProposalId, parsed);
  }

  public async getUndoApproval(undoProposalId: string): Promise<DurableUndoApprovalRecord | null> {
    return this.undoApprovals.get(undoProposalId) ?? null;
  }

  public async transitionUndoApprovalConditionally(params: {
    readonly undoProposalId: string;
    readonly expectedVersion: number;
    readonly expectedUndoDigest: string;
    readonly nextStatus: 'APPROVED_CONSUMED' | 'DECLINED' | 'EXPIRED';
    readonly actorId: string | null;
    readonly actorAccountAlias: string | null;
    readonly actorExpectedAwsAccountId: string | null;
    readonly decidedAtUtc: string | null;
    readonly consumedUndoOperationKey: string | null;
  }): Promise<DurableUndoApprovalRecord> {
    const current = this.undoApprovals.get(params.undoProposalId);
    if (!current) {
      throw new ConditionalCheckFailedError(
        'transitionUndoApprovalConditionally',
        `Undo approval '${params.undoProposalId}' not found`,
      );
    }
    if (current.version !== params.expectedVersion) {
      throw new ConditionalCheckFailedError(
        'transitionUndoApprovalConditionally',
        `Undo version mismatch for '${params.undoProposalId}'`,
      );
    }
    if (current.status !== 'PENDING') {
      throw new ConditionalCheckFailedError(
        'transitionUndoApprovalConditionally',
        `Undo approval '${params.undoProposalId}' already finalized as '${current.status}'`,
      );
    }
    if (current.undoDigest !== params.expectedUndoDigest) {
      throw new ConditionalCheckFailedError(
        'transitionUndoApprovalConditionally',
        `Undo digest mismatch for '${params.undoProposalId}'`,
      );
    }
    const updated = DurableUndoApprovalRecordSchema.parse({
      ...current,
      version: current.version + 1,
      status: params.nextStatus,
      actorId: params.actorId,
      actorAccountAlias: params.actorAccountAlias,
      actorExpectedAwsAccountId: params.actorExpectedAwsAccountId,
      decidedAtUtc: params.decidedAtUtc,
      consumedUndoOperationKey: params.consumedUndoOperationKey,
    });
    this.undoApprovals.set(params.undoProposalId, updated);
    return updated;
  }

  public async getTargetLock(targetKey: string): Promise<TargetLockRecord | null> {
    return this.locks.get(targetKey) ?? null;
  }

  public async acquireTargetLock(params: {
    readonly targetKey: string;
    readonly operationKey: string;
    readonly nowUtc: string;
  }): Promise<TargetLockRecord> {
    const existing = this.locks.get(params.targetKey);
    if (existing?.heldDueToUncertainty) {
      throw new TargetWriteHoldError(
        params.targetKey,
        existing.holdReason ?? 'Previous operation left target state uncertain',
      );
    }
    if (existing && existing.activeOperationKey !== null) {
      throw new ConditionalCheckFailedError(
        'acquireTargetLock',
        `Target '${params.targetKey}' is currently locked by '${existing.activeOperationKey}'`,
      );
    }
    const next = TargetLockRecordSchema.parse({
      schemaVersion: '1.0.0',
      pk: `TARGET#${params.targetKey}`,
      sk: 'LOCK',
      version: (existing?.version ?? 0) + 1,
      targetKey: params.targetKey,
      activeOperationKey: params.operationKey,
      heldDueToUncertainty: false,
      holdOperationKey: null,
      holdReason: null,
      lockedAtUtc: params.nowUtc,
      updatedAtUtc: params.nowUtc,
    });
    this.locks.set(params.targetKey, next);
    return next;
  }

  public async releaseTargetLock(params: {
    readonly targetKey: string;
    readonly operationKey: string;
    readonly nowUtc: string;
  }): Promise<TargetLockRecord> {
    const existing = this.locks.get(params.targetKey);
    if (!existing || existing.activeOperationKey !== params.operationKey) {
      throw new ConditionalCheckFailedError(
        'releaseTargetLock',
        `Lock on '${params.targetKey}' is not held by '${params.operationKey}'`,
      );
    }
    if (existing.heldDueToUncertainty) {
      throw new ConditionalCheckFailedError(
        'releaseTargetLock',
        `Lock on '${params.targetKey}' has active uncertainty hold and cannot use standard release`,
      );
    }
    const next = TargetLockRecordSchema.parse({
      ...existing,
      version: existing.version + 1,
      activeOperationKey: null,
      heldDueToUncertainty: false,
      holdOperationKey: null,
      holdReason: null,
      lockedAtUtc: null,
      updatedAtUtc: params.nowUtc,
    });
    this.locks.set(params.targetKey, next);
    return next;
  }

  public async setTargetHold(params: {
    readonly targetKey: string;
    readonly operationKey: string;
    readonly reason: string;
    readonly nowUtc: string;
  }): Promise<TargetLockRecord> {
    const existing = this.locks.get(params.targetKey);
    if (
      existing &&
      existing.activeOperationKey !== null &&
      existing.activeOperationKey !== params.operationKey
    ) {
      throw new ConditionalCheckFailedError(
        'setTargetHold',
        `Lock on '${params.targetKey}' belongs to '${existing.activeOperationKey}', cannot hold under '${params.operationKey}'`,
      );
    }
    if (
      existing?.heldDueToUncertainty &&
      existing.holdOperationKey !== null &&
      existing.holdOperationKey !== params.operationKey
    ) {
      throw new ConditionalCheckFailedError(
        'setTargetHold',
        `Target '${params.targetKey}' already held by '${existing.holdOperationKey}'`,
      );
    }
    const next = TargetLockRecordSchema.parse({
      schemaVersion: '1.0.0',
      pk: `TARGET#${params.targetKey}`,
      sk: 'LOCK',
      version: (existing?.version ?? 0) + 1,
      targetKey: params.targetKey,
      activeOperationKey: null,
      heldDueToUncertainty: true,
      holdOperationKey: params.operationKey,
      holdReason: params.reason,
      lockedAtUtc: null,
      updatedAtUtc: params.nowUtc,
    });
    this.locks.set(params.targetKey, next);
    return next;
  }

  public async clearTargetHoldOnVerifiedRecovery(params: {
    readonly targetKey: string;
    readonly operationKey: string;
    readonly expectedVersion: number;
    readonly nowUtc: string;
  }): Promise<TargetLockRecord> {
    const existing = this.locks.get(params.targetKey);
    if (!existing) {
      throw new ConditionalCheckFailedError(
        'clearTargetHoldOnVerifiedRecovery',
        `No target lock exists for '${params.targetKey}'`,
      );
    }
    if (!existing.heldDueToUncertainty || existing.holdOperationKey !== params.operationKey) {
      throw new ConditionalCheckFailedError(
        'clearTargetHoldOnVerifiedRecovery',
        `Operation '${params.operationKey}' does not own uncertainty hold on '${params.targetKey}' (owner='${String(existing.holdOperationKey)}')`,
      );
    }
    if (existing.version !== params.expectedVersion) {
      throw new ConditionalCheckFailedError(
        'clearTargetHoldOnVerifiedRecovery',
        `Optimistic version mismatch clearing hold on '${params.targetKey}': expected ${params.expectedVersion}, got ${existing.version}`,
      );
    }
    const next = TargetLockRecordSchema.parse({
      ...existing,
      version: existing.version + 1,
      activeOperationKey: null,
      heldDueToUncertainty: false,
      holdOperationKey: null,
      holdReason: null,
      lockedAtUtc: null,
      updatedAtUtc: params.nowUtc,
    });
    this.locks.set(params.targetKey, next);
    return next;
  }

  public async reserveOperationIfAbsent(record: OperationRecord): Promise<void> {
    const parsed = OperationRecordSchema.parse(record);
    if (this.operations.has(parsed.operationKey)) {
      throw new ConditionalCheckFailedError(
        'reserveOperationIfAbsent',
        `Operation '${parsed.operationKey}' already exists`,
      );
    }
    if (this.idempotencyIndex.has(parsed.idempotencyKey)) {
      throw new ConditionalCheckFailedError(
        'reserveOperationIfAbsent',
        `Idempotency key '${parsed.idempotencyKey}' already reserved`,
      );
    }
    this.operations.set(parsed.operationKey, parsed);
    this.idempotencyIndex.set(parsed.idempotencyKey, parsed.operationKey);
  }

  public async getOperation(operationKey: string): Promise<OperationRecord | null> {
    return this.operations.get(operationKey) ?? null;
  }

  public async getOperationByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<OperationRecord | null> {
    const operationKey = this.idempotencyIndex.get(idempotencyKey);
    return operationKey ? (this.operations.get(operationKey) ?? null) : null;
  }

  public async updateOperationWithVersion(params: {
    readonly operationKey: string;
    readonly expectedVersion: number;
    readonly nextStatus: OperationRecord['status'];
    readonly afterConfig: OperationRecord['afterConfig'];
    readonly updatedAtUtc: string;
    readonly dispatchGuard?: {
      readonly controls: ResponseControlState;
      readonly intent: WorkloadIntent;
      readonly actor: AuthenticatedActor | null;
      readonly standingPolicy: StandingPolicy | null;
    };
  }): Promise<OperationRecord> {
    const existing = this.operations.get(params.operationKey);
    if (!existing) {
      throw new ConditionalCheckFailedError(
        'updateOperationWithVersion',
        `Operation '${params.operationKey}' does not exist`,
      );
    }
    if (existing.version !== params.expectedVersion) {
      throw new ConditionalCheckFailedError(
        'updateOperationWithVersion',
        `Version mismatch on operation '${params.operationKey}'`,
      );
    }
    if (params.nextStatus === 'DISPATCHED') {
      const guard = params.dispatchGuard;
      const scope = buildTargetKey({ ...existing, service: 'aws-lambda' });
      if (!guard ||
          canonicalJson(this.trustedControls.get(scope) ?? null) !== canonicalJson(guard.controls) ||
          canonicalJson(this.trustedIntents.get(scope) ?? null) !== canonicalJson(guard.intent) ||
          (guard.actor && canonicalJson(this.trustedActors.get(guard.actor.actorId) ?? null) !== canonicalJson(guard.actor)) ||
          (guard.standingPolicy && canonicalJson(this.trustedStandingPolicies.get(guard.standingPolicy.standingPolicyId) ?? null) !== canonicalJson(guard.standingPolicy))) {
        throw new ConditionalCheckFailedError('updateOperationWithVersion', 'Trusted authorization changed before dispatch');
      }
    }
    const next = OperationRecordSchema.parse({
      ...existing,
      version: existing.version + 1,
      status: params.nextStatus,
      afterConfig: params.afterConfig,
      updatedAtUtc: params.updatedAtUtc,
    });
    this.operations.set(params.operationKey, next);
    return next;
  }

  public async appendAuditEntryIfNextSequence(entry: DurableAuditEntry): Promise<void> {
    const parsed = DurableAuditEntrySchema.parse(entry);
    const currentHead = this.auditEntries[this.auditEntries.length - 1];
    const expectedSequence = currentHead ? currentHead.sequence + 1 : 1;
    const expectedPrevDigest = currentHead ? currentHead.entryDigest : GENESIS_AUDIT_DIGEST;
    if (parsed.sequence !== expectedSequence) {
      throw new ConditionalCheckFailedError(
        'appendAuditEntryIfNextSequence',
        `Expected audit sequence ${expectedSequence}, got ${parsed.sequence}`,
      );
    }
    if (parsed.previousDigest !== expectedPrevDigest) {
      throw new ConditionalCheckFailedError(
        'appendAuditEntryIfNextSequence',
        `Audit previousDigest mismatch at sequence ${parsed.sequence}`,
      );
    }
    this.auditEntries.push(parsed);
  }

  public async listAuditEntries(scope?: {
    readonly accountAlias?: string;
    readonly region?: string;
    readonly resourceId?: string;
  }): Promise<readonly DurableAuditEntry[]> {
    if (!scope) {
      return [...this.auditEntries];
    }
    return this.auditEntries.filter((entry) => {
      if (scope.accountAlias !== undefined && entry.accountAlias !== scope.accountAlias) {
        return false;
      }
      if (scope.region !== undefined && entry.region !== scope.region) {
        return false;
      }
      if (scope.resourceId !== undefined && entry.resourceId !== scope.resourceId) {
        return false;
      }
      return true;
    });
  }

  public async saveExecutionSnapshotIfVersion(
    snapshot: StepFunctionsExecutionSnapshot,
    expectedVersion: number | null,
  ): Promise<void> {
    const parsed = StepFunctionsExecutionSnapshotSchema.parse(snapshot);
    const existing = this.executions.get(parsed.executionId);
    if (expectedVersion === null) {
      if (existing) {
        throw new ConditionalCheckFailedError(
          'saveExecutionSnapshotIfVersion',
          `Execution '${parsed.executionId}' already exists`,
        );
      }
      if (parsed.version !== 1) {
        throw new ConditionalCheckFailedError(
          'saveExecutionSnapshotIfVersion',
          `Initial execution version must be 1`,
        );
      }
    } else {
      if (!existing || existing.version !== expectedVersion) {
        throw new ConditionalCheckFailedError(
          'saveExecutionSnapshotIfVersion',
          `Execution '${parsed.executionId}' version mismatch: expected ${expectedVersion}, got ${String(existing?.version)}`,
        );
      }
      if (parsed.version !== expectedVersion + 1) {
        throw new ConditionalCheckFailedError(
          'saveExecutionSnapshotIfVersion',
          `Next execution version must equal expectedVersion + 1`,
        );
      }
    }
    this.executions.set(parsed.executionId, parsed);
  }

  public async getExecutionSnapshot(
    executionId: string,
  ): Promise<StepFunctionsExecutionSnapshot | null> {
    return this.executions.get(executionId) ?? null;
  }

  /**
   * Test-only helper for A09: mutates an immutable stored audit record directly in storage
   * to verify chain inconsistency detection against an independent checkpoint.
   */
  public tamperStoredAuditEntryForTest(sequence: number, mutatedReason: string): void {
    const index = this.auditEntries.findIndex((entry) => entry.sequence === sequence);
    if (index === -1) {
      throw new Error(`Audit sequence ${sequence} not found for tamper test`);
    }
    const existing = this.auditEntries[index]!;
    this.auditEntries[index] = {
      ...existing,
      reason: mutatedReason,
    };
  }
}
