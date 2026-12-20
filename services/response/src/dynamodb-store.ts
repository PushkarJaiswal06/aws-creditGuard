import {
  canonicalJson,
  ApprovalOutboxRecordSchema,
  AuthenticatedActorSchema,
  DurableApprovalRecordSchema,
  DurableAuditEntrySchema,
  DurableUndoApprovalRecordSchema,
  FleetRegistrySchema,
  OperatorSettingsSchema,
  FollowUpQueueSampleSchema,
  FollowUpTelemetrySampleSchema,
  IncidentRevisionRecordSchema,
  IncidentWakeLeaseSchema,
  InvestigationResultRecordSchema,
  OperationRecordSchema,
  parseFunding,
  parsePriceCatalog,
  parseResponseControlState,
  parseWorkloadIntent,
  PrivateCallbackRecordSchema,
  StandingPolicySchema,
  StepFunctionsExecutionSnapshotSchema,
  TargetLockRecordSchema,
  type ApprovalOutboxRecord,
  type AuthenticatedActor,
  type DurableApprovalRecord,
  type DurableAuditEntry,
  type DurableUndoApprovalRecord,
  type FleetRegistry,
  type OperatorSettings,
  type FollowUpQueueSample,
  type FollowUpTelemetrySample,
  type Funding,
  type IncidentRevisionRecord,
  type IncidentWakeLease,
  type InvestigationResultRecord,
  type OperationRecord,
  type PriceCatalog,
  type PrivateCallbackRecord,
  type ResponseControlState,
  type StandingPolicy,
  type StepFunctionsExecutionSnapshot,
  type TargetLockRecord,
  type WorkloadIntent,
} from '@credit-guard/contracts';
import {
  Ec2CaseRecordSchema,
  Ec2InventoryViewSchema,
  type Ec2CaseRecord,
  type Ec2InventoryView,
} from './ec2-case-schema.js';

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
  /** Trusted fleet of Lambda targets swept by the scheduled investigator. */
  putTrustedFleetRegistry?(registry: FleetRegistry): Promise<void>;
  getTrustedFleetRegistry?(accountAlias: string, region: string): Promise<FleetRegistry | null>;
  putTrustedActorIdentity(actor: AuthenticatedActor): Promise<void>;
  getTrustedActorIdentity(actorId: string): Promise<AuthenticatedActor | null>;
  /** Display-only operator console settings (SETTINGS# partition). */
  putOperatorSettings?(settings: OperatorSettings): Promise<void>;
  getOperatorSettings?(accountAlias: string, actorId: string): Promise<OperatorSettings | null>;

  putPrivateCallbackTokenDigest(executionId: string, taskTokenDigest: string): Promise<void>;
  verifyPrivateCallbackTokenDigest(executionId: string, taskTokenDigest: string): Promise<boolean>;
  revokePrivateCallbackToken(executionId: string): Promise<void>;

  putPrivateCallbackRecord(record: PrivateCallbackRecord): Promise<void>;
  getPrivateCallbackRecord(
    executionId: string,
    phase: 'execute' | 'undo',
  ): Promise<PrivateCallbackRecord | null>;
  consumePrivateCallbackRecordConditionally(params: {
    readonly executionId: string;
    readonly phase: 'execute' | 'undo';
    readonly expectedVersion: number;
  }): Promise<PrivateCallbackRecord>;

  putTrustedPriceCatalog(catalog: PriceCatalog): Promise<void>;
  getTrustedPriceCatalog(priceVersion: string): Promise<PriceCatalog | null>;

  putTrustedFundingSnapshot(funding: Funding): Promise<void>;
  getTrustedFundingSnapshot(accountAlias: string): Promise<Funding | null>;

  putLiveTelemetrySample(sample: FollowUpTelemetrySample): Promise<void>;
  getLatestLiveTelemetrySample(
    accountAlias: string,
    region: string,
    resourceId: string,
  ): Promise<FollowUpTelemetrySample | null>;
  getLatestLiveTelemetrySampleBefore?(params: {
    readonly accountAlias: string;
    readonly region: string;
    readonly resourceId: string;
    readonly beforeUtc: string;
  }): Promise<FollowUpTelemetrySample | null>;
  putPreActionTelemetryBaseline?(
    operationKey: string,
    sample: FollowUpTelemetrySample,
  ): Promise<void>;
  getPreActionTelemetryBaseline?(params: {
    readonly accountAlias: string;
    readonly region: string;
    readonly resourceId: string;
    readonly operationKey: string;
  }): Promise<FollowUpTelemetrySample | null>;
  putLiveQueueSample(sample: FollowUpQueueSample): Promise<void>;
  getRecentLiveQueueSamples(
    accountAlias: string,
    region: string,
    resourceId: string,
    limit?: number,
  ): Promise<readonly FollowUpQueueSample[]>;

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
    readonly mfaAssurance?: DurableApprovalRecord['mfaAssurance'];
    readonly decision: 'approve' | 'decline' | null;
    readonly decidedAtUtc: string | null;
    readonly consumedOperationKey: string | null;
    readonly outboxItem: ApprovalOutboxRecord;
  }): Promise<{
    readonly approval: DurableApprovalRecord;
    readonly outboxItem: ApprovalOutboxRecord;
  }>;
  getOutboxItem(outboxId: string): Promise<ApprovalOutboxRecord | null>;
  putOutboxItemIfAbsent(outboxItem: ApprovalOutboxRecord): Promise<void>;
  listPendingOutboxItems(proposalId: string): Promise<readonly ApprovalOutboxRecord[]>;
  listAllPendingOutboxItems(limit?: number): Promise<readonly ApprovalOutboxRecord[]>;
  markOutboxDeliveredConditionally(
    outboxId: string,
    expectedVersion: number,
    deliveredAtUtc: string,
  ): Promise<ApprovalOutboxRecord>;
  claimOutboxDispatchConditionally(
    outboxId: string,
    expectedVersion: number,
    claimedAtUtc: string,
  ): Promise<ApprovalOutboxRecord>;
  recordOutboxAttemptFailureConditionally(params: {
    readonly outboxId: string;
    readonly expectedVersion: number;
    readonly errorMessage: string;
    readonly deadLetter: boolean;
  }): Promise<ApprovalOutboxRecord>;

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
  transitionUndoApprovalAndEnqueueOutbox?(params: {
    readonly undoProposalId: string;
    readonly expectedVersion: number;
    readonly expectedUndoDigest: string;
    readonly nextStatus: 'APPROVED_CONSUMED' | 'DECLINED' | 'EXPIRED';
    readonly actorId: string | null;
    readonly actorAccountAlias: string | null;
    readonly actorExpectedAwsAccountId: string | null;
    readonly decidedAtUtc: string | null;
    readonly consumedUndoOperationKey: string | null;
    readonly outboxItem: ApprovalOutboxRecord;
  }): Promise<{
    readonly approval: DurableUndoApprovalRecord;
    readonly outboxItem: ApprovalOutboxRecord;
  }>;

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

  putIncidentRevisionIfNext(record: IncidentRevisionRecord): Promise<void>;
  getLatestIncidentRevision(incidentId: string): Promise<IncidentRevisionRecord | null>;
  listLatestIncidentRevisions?(scope?: {
    readonly accountAlias?: string;
    readonly region?: string;
    readonly resourceId?: string;
    readonly limit?: number;
  }): Promise<readonly IncidentRevisionRecord[]>;

  getInvestigationWakeLease(incidentId: string, revision: number): Promise<IncidentWakeLease | null>;
  acquireInvestigationWakeLease(params: {
    readonly incidentId: string;
    readonly revision: number;
    readonly leaseOwner: string;
    readonly nowUtc: string;
    readonly leaseTtlSeconds?: number;
  }): Promise<IncidentWakeLease | null>;
  completeInvestigationWakeLease(params: {
    readonly incidentId: string;
    readonly revision: number;
    readonly expectedVersion: number;
    readonly completedAtUtc: string;
    readonly investigationSource: 'deterministic' | 'strands';
    readonly fallbackReason: string | null;
  }): Promise<IncidentWakeLease>;

  putInvestigationResultIfAbsent(record: InvestigationResultRecord): Promise<void>;
  getInvestigationResult(
    incidentId: string,
    revision: number,
  ): Promise<InvestigationResultRecord | null>;

  putExecutionHandoffIfAbsent?(record: ExecutionHandoffRecord): Promise<void>;
  updateExecutionHandoffNotification?(params: {
    readonly incidentId: string;
    readonly revision: number;
    readonly notificationStatus: 'PENDING' | 'SENT' | 'RETRY_PENDING';
    readonly notificationMessageId: string | null;
    readonly notificationLastError?: string | null;
    readonly updatedAtUtc: string;
  }): Promise<ExecutionHandoffRecord>;
  getExecutionHandoff?(
    incidentId: string,
    revision: number,
  ): Promise<ExecutionHandoffRecord | null>;
  listPendingInvestigationNotifications?(): Promise<readonly ExecutionHandoffRecord[]>;
}

export interface ExecutionHandoffRecord {
  readonly incidentId: string;
  readonly revision: number;
  readonly executionId: string;
  readonly proposalDigest: string;
  readonly inputDigest?: string;
  readonly executionArn: string;
  readonly startedAtUtc: string;
  readonly notificationStatus?: 'PENDING' | 'SENT' | 'RETRY_PENDING';
  readonly notificationMessageId?: string | null;
  readonly notificationLastError?: string | null;
  readonly notificationUpdatedAtUtc?: string;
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
  private readonly trustedFleets = new Map<string, FleetRegistry>();

  public async putTrustedFleetRegistry(registry: FleetRegistry): Promise<void> {
    const parsed = FleetRegistrySchema.parse(registry);
    this.trustedFleets.set(`${parsed.accountAlias}::${parsed.region}`, parsed);
  }

  public async getTrustedFleetRegistry(accountAlias: string, region: string): Promise<FleetRegistry | null> {
    return this.trustedFleets.get(`${accountAlias}::${region}`) ?? null;
  }

  private readonly operatorSettings = new Map<string, OperatorSettings>();

  public async putOperatorSettings(settings: OperatorSettings): Promise<void> {
    const parsed = OperatorSettingsSchema.parse(settings);
    this.operatorSettings.set(`${parsed.accountAlias}::${parsed.actorId}`, parsed);
  }

  public async getOperatorSettings(accountAlias: string, actorId: string): Promise<OperatorSettings | null> {
    return this.operatorSettings.get(`${accountAlias}::${actorId}`) ?? null;
  }

  private readonly ec2Views = new Map<string, Ec2InventoryView>();
  private readonly ec2Cases = new Map<string, Ec2CaseRecord>();

  public async putEc2InventoryView(view: Ec2InventoryView): Promise<void> {
    const parsed = Ec2InventoryViewSchema.parse(view);
    this.ec2Views.set(`${parsed.accountAlias}::${parsed.region}::${parsed.resourceId}`, parsed);
  }

  public async listEc2InventoryViews(accountAlias: string, region: string): Promise<readonly Ec2InventoryView[]> {
    return [...this.ec2Views.values()].filter((v) => v.accountAlias === accountAlias && v.region === region);
  }

  public async putEc2CaseIfAbsent(record: Ec2CaseRecord): Promise<void> {
    const parsed = Ec2CaseRecordSchema.parse(record);
    const k = `${parsed.accountAlias}::${parsed.region}::${parsed.caseId}`;
    if (this.ec2Cases.has(k)) throw new ConditionalCheckFailedError('putEc2CaseIfAbsent', 'EC2 case already exists');
    this.ec2Cases.set(k, parsed);
  }

  public async getEc2Case(accountAlias: string, region: string, caseId: string): Promise<Ec2CaseRecord | null> {
    return this.ec2Cases.get(`${accountAlias}::${region}::${caseId}`) ?? null;
  }

  public async replaceEc2CaseConditionally(previous: Ec2CaseRecord, next: Ec2CaseRecord): Promise<void> {
    const parsed = Ec2CaseRecordSchema.parse(next);
    const k = `${previous.accountAlias}::${previous.region}::${previous.caseId}`;
    const current = this.ec2Cases.get(k);
    if (!current || canonicalJson(current) !== canonicalJson(previous) || parsed.caseId !== previous.caseId ||
        parsed.version !== previous.version + 1) {
      throw new ConditionalCheckFailedError('replaceEc2CaseConditionally', 'EC2 case changed concurrently');
    }
    this.ec2Cases.set(k, parsed);
  }

  public async listEc2Cases(accountAlias: string, region: string): Promise<readonly Ec2CaseRecord[]> {
    return [...this.ec2Cases.values()]
      .filter((c) => c.accountAlias === accountAlias && c.region === region)
      .sort((a, b) => a.createdAtUtc.localeCompare(b.createdAtUtc));
  }
  private readonly trustedStandingPolicies = new Map<string, StandingPolicy>();
  private readonly trustedActors = new Map<string, AuthenticatedActor>();
  private readonly callbackTokenVault = new Map<string, string>();
  private readonly privateCallbacks = new Map<string, PrivateCallbackRecord>();
  private readonly wakeLeases = new Map<string, IncidentWakeLease>();
  private readonly priceCatalogs = new Map<string, PriceCatalog>();
  private readonly fundingSnapshots = new Map<string, Funding>();
  private readonly investigationResults = new Map<string, InvestigationResultRecord>();
  private readonly liveTelemetryHistory = new Map<string, FollowUpTelemetrySample[]>();
  private readonly preActionTelemetryBaselines = new Map<string, FollowUpTelemetrySample>();
  private readonly executionHandoffs = new Map<string, ExecutionHandoffRecord>();
  private readonly liveQueueHistory = new Map<string, FollowUpQueueSample[]>();

  private readonly approvals = new Map<string, DurableApprovalRecord>();
  private readonly undoApprovals = new Map<string, DurableUndoApprovalRecord>();
  private readonly outbox = new Map<string, ApprovalOutboxRecord>();
  private readonly locks = new Map<string, TargetLockRecord>();
  private readonly operations = new Map<string, OperationRecord>();
  private readonly idempotencyIndex = new Map<string, string>();
  private readonly auditEntries: DurableAuditEntry[] = [];
  private readonly executions = new Map<string, StepFunctionsExecutionSnapshot>();
  private readonly incidentRevisions = new Map<string, IncidentRevisionRecord[]>();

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

  public async putPrivateCallbackRecord(record: PrivateCallbackRecord): Promise<void> {
    const parsed = PrivateCallbackRecordSchema.parse(record);
    const key = `${parsed.executionId}::${parsed.phase}`;
    if (this.privateCallbacks.has(key)) {
      throw new ConditionalCheckFailedError(
        'putPrivateCallbackRecord',
        `Private callback already registered for '${key}'`,
      );
    }
    this.privateCallbacks.set(key, parsed);
    if (parsed.phase === 'execute' && !this.callbackTokenVault.has(parsed.executionId)) {
      this.callbackTokenVault.set(parsed.executionId, parsed.tokenDigest);
    }
  }

  public async getPrivateCallbackRecord(
    executionId: string,
    phase: 'execute' | 'undo',
  ): Promise<PrivateCallbackRecord | null> {
    return this.privateCallbacks.get(`${executionId}::${phase}`) ?? null;
  }

  public async consumePrivateCallbackRecordConditionally(params: {
    readonly executionId: string;
    readonly phase: 'execute' | 'undo';
    readonly expectedVersion: number;
  }): Promise<PrivateCallbackRecord> {
    const key = `${params.executionId}::${params.phase}`;
    const existing = this.privateCallbacks.get(key);
    if (!existing || existing.version !== params.expectedVersion || existing.consumed) {
      throw new ConditionalCheckFailedError(
        'consumePrivateCallbackRecordConditionally',
        `Private callback '${key}' cannot transition`,
      );
    }
    const next = PrivateCallbackRecordSchema.parse({
      ...existing,
      version: existing.version + 1,
      consumed: true,
    });
    this.privateCallbacks.set(key, next);
    return next;
  }

  public async putTrustedPriceCatalog(catalog: PriceCatalog): Promise<void> {
    const parsed = parsePriceCatalog(catalog);
    this.priceCatalogs.set(parsed.priceVersion, parsed);
  }

  public async getTrustedPriceCatalog(priceVersion: string): Promise<PriceCatalog | null> {
    return this.priceCatalogs.get(priceVersion) ?? null;
  }

  public async putTrustedFundingSnapshot(funding: Funding): Promise<void> {
    const parsed = parseFunding(funding);
    this.fundingSnapshots.set(parsed.accountAlias, parsed);
  }

  public async getTrustedFundingSnapshot(accountAlias: string): Promise<Funding | null> {
    return this.fundingSnapshots.get(accountAlias) ?? null;
  }

  public async putLiveTelemetrySample(sample: FollowUpTelemetrySample): Promise<void> {
    const parsed = FollowUpTelemetrySampleSchema.parse(sample);
    const key = buildTargetKey({
      accountAlias: parsed.accountAlias,
      region: parsed.region,
      service: 'aws-lambda',
      resourceId: parsed.resourceId,
    });
    const existing = this.liveTelemetryHistory.get(key) ?? [];
    this.liveTelemetryHistory.set(key, [...existing, parsed]);
  }

  public async getLatestLiveTelemetrySample(
    accountAlias: string,
    region: string,
    resourceId: string,
  ): Promise<FollowUpTelemetrySample | null> {
    const key = buildTargetKey({ accountAlias, region, service: 'aws-lambda', resourceId });
    const list = this.liveTelemetryHistory.get(key);
    return list && list.length > 0 ? list[list.length - 1]! : null;
  }

  public async getLatestLiveTelemetrySampleBefore(params: {
    readonly accountAlias: string;
    readonly region: string;
    readonly resourceId: string;
    readonly beforeUtc: string;
  }): Promise<FollowUpTelemetrySample | null> {
    const key = buildTargetKey({
      accountAlias: params.accountAlias,
      region: params.region,
      service: 'aws-lambda',
      resourceId: params.resourceId,
    });
    const beforeMs = Date.parse(params.beforeUtc);
    const list = (this.liveTelemetryHistory.get(key) ?? []).filter(
      (s) => Date.parse(s.windowEndUtc) <= beforeMs,
    );
    list.sort((a, b) => Date.parse(a.windowEndUtc) - Date.parse(b.windowEndUtc));
    return list.length > 0 ? list[list.length - 1]! : null;
  }

  public async putPreActionTelemetryBaseline(
    operationKey: string,
    sample: FollowUpTelemetrySample,
  ): Promise<void> {
    const parsed = FollowUpTelemetrySampleSchema.parse(sample);
    const targetKey = buildTargetKey({
      accountAlias: parsed.accountAlias,
      region: parsed.region,
      service: 'aws-lambda',
      resourceId: parsed.resourceId,
    });
    const mapKey = `${targetKey}::${operationKey}`;
    if (!this.preActionTelemetryBaselines.has(mapKey)) {
      this.preActionTelemetryBaselines.set(mapKey, parsed);
    }
  }

  public async getPreActionTelemetryBaseline(params: {
    readonly accountAlias: string;
    readonly region: string;
    readonly resourceId: string;
    readonly operationKey: string;
  }): Promise<FollowUpTelemetrySample | null> {
    const targetKey = buildTargetKey({
      accountAlias: params.accountAlias,
      region: params.region,
      service: 'aws-lambda',
      resourceId: params.resourceId,
    });
    return this.preActionTelemetryBaselines.get(`${targetKey}::${params.operationKey}`) ?? null;
  }

  public async putLiveQueueSample(sample: FollowUpQueueSample): Promise<void> {
    const parsed = FollowUpQueueSampleSchema.parse(sample);
    const key = buildTargetKey({
      accountAlias: parsed.accountAlias,
      region: parsed.region,
      service: 'aws-lambda',
      resourceId: parsed.resourceId,
    });
    const existing = this.liveQueueHistory.get(key) ?? [];
    this.liveQueueHistory.set(key, [...existing, parsed]);
  }

  public async getRecentLiveQueueSamples(
    accountAlias: string,
    region: string,
    resourceId: string,
    limit = 2,
  ): Promise<readonly FollowUpQueueSample[]> {
    const key = buildTargetKey({ accountAlias, region, service: 'aws-lambda', resourceId });
    const list = this.liveQueueHistory.get(key) ?? [];
    return list.slice(Math.max(0, list.length - limit));
  }

  public async transitionUndoApprovalAndEnqueueOutbox(params: {
    readonly undoProposalId: string;
    readonly expectedVersion: number;
    readonly expectedUndoDigest: string;
    readonly nextStatus: 'APPROVED_CONSUMED' | 'DECLINED' | 'EXPIRED';
    readonly actorId: string | null;
    readonly actorAccountAlias: string | null;
    readonly actorExpectedAwsAccountId: string | null;
    readonly decidedAtUtc: string | null;
    readonly consumedUndoOperationKey: string | null;
    readonly outboxItem: ApprovalOutboxRecord;
  }): Promise<{
    readonly approval: DurableUndoApprovalRecord;
    readonly outboxItem: ApprovalOutboxRecord;
  }> {
    const parsedOutbox = ApprovalOutboxRecordSchema.parse(params.outboxItem);
    if (this.outbox.has(parsedOutbox.outboxId)) {
      throw new ConditionalCheckFailedError(
        'transitionUndoApprovalAndEnqueueOutbox',
        `Outbox '${parsedOutbox.outboxId}' already exists`,
      );
    }
    const approval = await this.transitionUndoApprovalConditionally(params);
    this.outbox.set(parsedOutbox.outboxId, parsedOutbox);
    return { approval, outboxItem: parsedOutbox };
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
    readonly mfaAssurance?: DurableApprovalRecord['mfaAssurance'];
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
      ...(params.mfaAssurance !== undefined ? { mfaAssurance: params.mfaAssurance } : {}),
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

  public async putOutboxItemIfAbsent(outboxItem: ApprovalOutboxRecord): Promise<void> {
    const parsed = ApprovalOutboxRecordSchema.parse(outboxItem);
    if (this.outbox.has(parsed.outboxId)) {
      throw new ConditionalCheckFailedError(
        'putOutboxItemIfAbsent',
        `Outbox item '${parsed.outboxId}' already exists`,
      );
    }
    this.outbox.set(parsed.outboxId, parsed);
  }

  public async listPendingOutboxItems(proposalId: string): Promise<readonly ApprovalOutboxRecord[]> {
    return [...this.outbox.values()].filter(
      (item) => item.proposalId === proposalId && item.deliveryStatus === 'PENDING_CALLBACK',
    );
  }

  public async listAllPendingOutboxItems(limit = 25): Promise<readonly ApprovalOutboxRecord[]> {
    return [...this.outbox.values()]
      .filter((item) => item.deliveryStatus === 'PENDING_CALLBACK')
      .sort((a, b) => a.createdAtUtc.localeCompare(b.createdAtUtc) || a.outboxId.localeCompare(b.outboxId))
      .slice(0, Math.max(1, limit));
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

  public async claimOutboxDispatchConditionally(
    outboxId: string,
    expectedVersion: number,
    claimedAtUtc: string,
  ): Promise<ApprovalOutboxRecord> {
    const existing = this.outbox.get(outboxId);
    if (!existing || existing.version !== expectedVersion || existing.deliveryStatus !== 'PENDING_CALLBACK') {
      throw new ConditionalCheckFailedError(
        'claimOutboxDispatchConditionally',
        `Outbox '${outboxId}' cannot be claimed at v=${expectedVersion}`,
      );
    }
    const updated = ApprovalOutboxRecordSchema.parse({
      ...existing,
      version: existing.version + 1,
      dispatchClaimedAtUtc: claimedAtUtc,
    });
    this.outbox.set(outboxId, updated);
    return updated;
  }

  public async recordOutboxAttemptFailureConditionally(params: {
    readonly outboxId: string;
    readonly expectedVersion: number;
    readonly errorMessage: string;
    readonly deadLetter: boolean;
  }): Promise<ApprovalOutboxRecord> {
    const existing = this.outbox.get(params.outboxId);
    if (!existing || existing.version !== params.expectedVersion || existing.deliveryStatus !== 'PENDING_CALLBACK') {
      throw new ConditionalCheckFailedError(
        'recordOutboxAttemptFailureConditionally',
        `Outbox '${params.outboxId}' cannot record failure at v=${params.expectedVersion}`,
      );
    }
    const updated = ApprovalOutboxRecordSchema.parse({
      ...existing,
      version: existing.version + 1,
      attemptCount: existing.attemptCount + 1,
      deliveryStatus: params.deadLetter ? 'DEAD_LETTERED' : 'PENDING_CALLBACK',
      lastError: params.errorMessage.slice(0, 240),
    });
    this.outbox.set(params.outboxId, updated);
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

  public async putIncidentRevisionIfNext(record: IncidentRevisionRecord): Promise<void> {
    const parsed = IncidentRevisionRecordSchema.parse(record);
    const list = this.incidentRevisions.get(parsed.incidentId) ?? [];
    const expectedRevision = list.length + 1;
    if (parsed.revision !== expectedRevision) {
      throw new ConditionalCheckFailedError(
        'putIncidentRevisionIfNext',
        `Expected incident '${parsed.incidentId}' revision ${expectedRevision}, got ${parsed.revision}`,
      );
    }
    this.incidentRevisions.set(parsed.incidentId, [...list, parsed]);
  }

  public async getLatestIncidentRevision(
    incidentId: string,
  ): Promise<IncidentRevisionRecord | null> {
    const list = this.incidentRevisions.get(incidentId);
    return list && list.length > 0 ? list[list.length - 1]! : null;
  }

  public async getInvestigationWakeLease(
    incidentId: string,
    revision: number,
  ): Promise<IncidentWakeLease | null> {
    return this.wakeLeases.get(`${incidentId}::${revision}`) ?? null;
  }

  public async acquireInvestigationWakeLease(params: {
    readonly incidentId: string;
    readonly revision: number;
    readonly leaseOwner: string;
    readonly nowUtc: string;
    readonly leaseTtlSeconds?: number;
  }): Promise<IncidentWakeLease | null> {
    const mapKey = `${params.incidentId}::${params.revision}`;
    const existing = this.wakeLeases.get(mapKey) ?? null;
    const nowMs = Date.parse(params.nowUtc);
    if (existing) {
      if (existing.status === 'COMPLETED') return null;
      if (nowMs < Date.parse(existing.leaseExpiresAtUtc)) return null;
    }
    const ttlMs = (params.leaseTtlSeconds ?? 60) * 1000;
    const next = IncidentWakeLeaseSchema.parse({
      schemaVersion: '1.0.0',
      pk: `WAKE#${params.incidentId}`,
      sk: `REV#${String(params.revision).padStart(8, '0')}`,
      version: (existing?.version ?? 0) + 1,
      incidentId: params.incidentId,
      revision: params.revision,
      status: 'LEASED',
      leaseOwner: params.leaseOwner,
      leasedAtUtc: params.nowUtc,
      leaseExpiresAtUtc: new Date(nowMs + ttlMs).toISOString(),
      completedAtUtc: null,
      investigationSource: null,
      fallbackReason: null,
    });
    this.wakeLeases.set(mapKey, next);
    return next;
  }

  public async completeInvestigationWakeLease(params: {
    readonly incidentId: string;
    readonly revision: number;
    readonly expectedVersion: number;
    readonly completedAtUtc: string;
    readonly investigationSource: 'deterministic' | 'strands';
    readonly fallbackReason: string | null;
  }): Promise<IncidentWakeLease> {
    const mapKey = `${params.incidentId}::${params.revision}`;
    const existing = this.wakeLeases.get(mapKey);
    if (!existing || existing.version !== params.expectedVersion || existing.status !== 'LEASED') {
      throw new ConditionalCheckFailedError(
        'completeInvestigationWakeLease',
        `Wake lease for ${params.incidentId} r${params.revision} version mismatch or not LEASED`,
      );
    }
    const updated = IncidentWakeLeaseSchema.parse({
      ...existing,
      version: existing.version + 1,
      status: 'COMPLETED',
      completedAtUtc: params.completedAtUtc,
      investigationSource: params.investigationSource,
      fallbackReason: params.fallbackReason,
    });
    this.wakeLeases.set(mapKey, updated);
    return updated;
  }

  public async putInvestigationResultIfAbsent(record: InvestigationResultRecord): Promise<void> {
    const parsed = InvestigationResultRecordSchema.parse(record);
    const mapKey = `${parsed.incidentId}::${parsed.revision}`;
    if (this.investigationResults.has(mapKey)) {
      throw new ConditionalCheckFailedError(
        'putInvestigationResultIfAbsent',
        `Investigation result for ${parsed.incidentId} r${parsed.revision} already exists`,
      );
    }
    this.investigationResults.set(mapKey, parsed);
  }

  public async getInvestigationResult(
    incidentId: string,
    revision: number,
  ): Promise<InvestigationResultRecord | null> {
    return this.investigationResults.get(`${incidentId}::${revision}`) ?? null;
  }

  public async putExecutionHandoffIfAbsent(record: ExecutionHandoffRecord): Promise<void> {
    const mapKey = `${record.incidentId}::${record.revision}`;
    if (this.executionHandoffs.has(mapKey)) {
      throw new ConditionalCheckFailedError(
        'putExecutionHandoffIfAbsent',
        `Execution handoff for ${record.incidentId} r${record.revision} already exists`,
      );
    }
    this.executionHandoffs.set(mapKey, record);
  }

  public async listPendingInvestigationNotifications(): Promise<readonly ExecutionHandoffRecord[]> {
    return [...this.executionHandoffs.values()].filter(
      (h) => h.notificationStatus === 'PENDING' || h.notificationStatus === 'RETRY_PENDING',
    );
  }

  public async listLatestIncidentRevisions(scope?: {
    readonly accountAlias?: string;
    readonly region?: string;
    readonly resourceId?: string;
    readonly limit?: number;
  }): Promise<readonly IncidentRevisionRecord[]> {
    const rows: IncidentRevisionRecord[] = [];
    for (const list of this.incidentRevisions.values()) {
      const latest = list[list.length - 1];
      if (!latest) continue;
      if (scope?.accountAlias && latest.accountAlias !== scope.accountAlias) continue;
      if (scope?.region && latest.region !== scope.region) continue;
      if (scope?.resourceId && latest.resourceId !== scope.resourceId) continue;
      rows.push(latest);
    }
    rows.sort((a, b) => Date.parse(b.recordedAtUtc) - Date.parse(a.recordedAtUtc));
    return scope?.limit ? rows.slice(0, Math.max(1, scope.limit)) : rows;
  }

  public async updateExecutionHandoffNotification(params: {
    readonly incidentId: string;
    readonly revision: number;
    readonly notificationStatus: 'PENDING' | 'SENT' | 'RETRY_PENDING';
    readonly notificationMessageId: string | null;
    readonly notificationLastError?: string | null;
    readonly updatedAtUtc: string;
  }): Promise<ExecutionHandoffRecord> {
    const mapKey = `${params.incidentId}::${params.revision}`;
    const existing = this.executionHandoffs.get(mapKey);
    if (!existing) {
      throw new ConditionalCheckFailedError(
        'updateExecutionHandoffNotification',
        `Execution handoff for ${params.incidentId} r${params.revision} not found`,
      );
    }
    const updated: ExecutionHandoffRecord = {
      ...existing,
      notificationStatus: params.notificationStatus,
      notificationMessageId: params.notificationMessageId,
      notificationLastError: params.notificationLastError ?? null,
      notificationUpdatedAtUtc: params.updatedAtUtc,
    };
    this.executionHandoffs.set(mapKey, updated);
    return updated;
  }

  public async getExecutionHandoff(incidentId: string, revision: number): Promise<ExecutionHandoffRecord | null> {
    return this.executionHandoffs.get(`${incidentId}::${revision}`) ?? null;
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
