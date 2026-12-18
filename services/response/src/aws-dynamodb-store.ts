import {
  DeleteItemCommand, GetItemCommand, PutItemCommand, QueryCommand, TransactWriteItemsCommand,
  type AttributeValue, DynamoDBClient, type TransactWriteItem,
} from '@aws-sdk/client-dynamodb';
import {
  canonicalJson, AwsRegionSchema, parseWithBoundary, ApprovalOutboxRecordSchema, AuthenticatedActorSchema,
  DurableApprovalRecordSchema, DurableAuditEntrySchema, DurableUndoApprovalRecordSchema,
  OperationRecordSchema, ResponseControlStateSchema, StandingPolicySchema,
  StepFunctionsExecutionSnapshotSchema, TargetLockRecordSchema, parseWorkloadIntent, SCHEMA_VERSION_V1,
  type DurableApprovalRecord, type DurableAuditEntry, type DurableUndoApprovalRecord,
  type OperationRecord, type ResponseControlState, type AuthenticatedActor, type StandingPolicy,
  type StepFunctionsExecutionSnapshot, type TargetLockRecord, type WorkloadIntent,
} from '@credit-guard/contracts';
import { AwsAccountIdSchema, createSdkScopeExecutor, type StsCallerIdentityClientFactory } from '@credit-guard/collectors';
import { buildTargetKey, ConditionalCheckFailedError, GENESIS_AUDIT_DIGEST, TargetWriteHoldError, type DynamoDbResponseStore } from './dynamodb-store.js';

type Key = { pk: string; sk: string };
type Args<K extends keyof DynamoDbResponseStore> = Parameters<DynamoDbResponseStore[K]>[0];
type Parser<T> = { parse(input: unknown): T };
const key = (pk: string, sk = 'RECORD'): Key => ({ pk, sk });
const wireKey = (k: Key): Record<string, AttributeValue> => ({ pk: { S: k.pk }, sk: { S: k.sk } });
const target = (state: { accountAlias: string; region: string; resourceId: string }) => buildTargetKey({ ...state, service: 'aws-lambda' });
const controlKey = (scope: string) => key('CONTROL#' + scope);
const intentKey = (scope: string) => key('INTENT#' + scope);
const actorKey = (id: string) => key('ACTOR#' + id);
const policyKey = (id: string) => key('POLICY#' + id);
const operationKey = (id: string) => key('OP#' + id);
const approvalKey = (id: string) => key('PROPOSAL#' + id, 'APPROVAL');
const undoKey = (id: string) => key('UNDO#' + id, 'APPROVAL');
const outboxKey = (id: string) => key('OUTBOXITEM#' + id);
const executionKey = (id: string) => key('EXECUTION#' + id);
const lockKey = (id: string) => key('TARGET#' + id, 'LOCK');
const fail = (operation: string): never => { throw new ConditionalCheckFailedError(operation, 'Stored state or version differs from the required snapshot'); };

function decode(item: Record<string, AttributeValue> | undefined): unknown {
  if (!item) return null;
  if (typeof item.payload?.S !== 'string') throw new Error('Missing response record payload');
  return JSON.parse(item.payload.S) as unknown;
}

/**
 * Persistent response store. The worker supplies a client authenticated for the
 * intended account/region and the table name from deployment configuration.
 * Canonical payload comparison provides conditional updates on distinct items.
 */
export class AwsDynamoDbResponseStore implements DynamoDbResponseStore {
  constructor(
    private readonly client: DynamoDBClient,
    private readonly table: string,
    private readonly scoped: <T>(operation: () => Promise<T>) => Promise<T> = operation => operation(),
  ) {
    if (!table) throw new Error('Response table name required');
  }

  private async read<T>(k: Key, parser: Parser<T>): Promise<T | null> {
    const response = await this.scoped(() => this.client.send(new GetItemCommand({
      TableName: this.table, Key: wireKey(k), ConsistentRead: true,
    })));
    const value = decode(response.Item);
    return value === null ? null : parser.parse(value);
  }

  private item(k: Key, value: unknown): Record<string, AttributeValue> {
    return { ...wireKey(k), payload: { S: canonicalJson(value) } };
  }

  private condition(previous: unknown) {
    return previous === null
      ? { ConditionExpression: 'attribute_not_exists(pk)' }
      : { ConditionExpression: '#payload = :old', ExpressionAttributeNames: { '#payload': 'payload' },
          ExpressionAttributeValues: { ':old': { S: canonicalJson(previous) } } };
  }

  private put(k: Key, value: unknown, previous: unknown): TransactWriteItem {
    return { Put: { TableName: this.table, Item: this.item(k, value), ...this.condition(previous) } };
  }

  private check(k: Key, previous: unknown): TransactWriteItem {
    return { ConditionCheck: { TableName: this.table, Key: wireKey(k), ...this.condition(previous) } };
  }

  private async tx(items: TransactWriteItem[]) {
    try {
      await this.scoped(() => this.client.send(new TransactWriteItemsCommand({ TransactItems: items })));
    } catch (error) {
      // Only definitive transaction cancellations can be treated as a conflict.
      if (error instanceof Error && error.name === 'TransactionCanceledException') fail('TransactWriteItems');
      throw error;
    }
  }

  private async overwrite(k: Key, value: unknown) {
    await this.scoped(() => this.client.send(new PutItemCommand({ TableName: this.table, Item: this.item(k, value) })));
  }

  private async query<T>(pk: string, parser: Parser<T>, prefix?: string): Promise<T[]> {
    const rows: T[] = [];
    let cursor: Record<string, AttributeValue> | undefined;
    do {
      const response = await this.scoped(() => this.client.send(new QueryCommand({
        TableName: this.table, ConsistentRead: true,
        KeyConditionExpression: prefix ? 'pk = :pk AND begins_with(sk, :prefix)' : 'pk = :pk',
        ExpressionAttributeValues: { ':pk': { S: pk }, ...(prefix ? { ':prefix': { S: prefix } } : {}) },
        ExclusiveStartKey: cursor,
      })));
      for (const item of response.Items ?? []) rows.push(parser.parse(decode(item)));
      cursor = response.LastEvaluatedKey;
    } while (cursor && Object.keys(cursor).length > 0);
    return rows;
  }

  async putTrustedControlState(state: ResponseControlState) {
    const parsed = ResponseControlStateSchema.parse(state);
    // Control and embedded standing-policy copies are installed atomically.
    const scope = target(parsed);
    const prior = await this.getTrustedControlState(parsed.accountAlias, parsed.region, parsed.resourceId);
    const writes = [this.put(controlKey(scope), parsed, prior)];
    const policies = new Map(parsed.standingPolicies.map(p => [p.standingPolicyId, p]));
    for (const p of policies.values()) writes.push(this.put(policyKey(p.standingPolicyId), p, await this.getTrustedStandingPolicy(p.standingPolicyId)));
    await this.tx(writes);
  }
  getTrustedControlState(accountAlias: string, region: string, resourceId: string) {
    return this.read(controlKey(target({ accountAlias, region, resourceId })), ResponseControlStateSchema);
  }
  async putTrustedWorkloadIntent(intent: WorkloadIntent) {
    const parsed = parseWorkloadIntent(intent);
    await this.overwrite(intentKey(target(parsed)), parsed);
  }
  getTrustedWorkloadIntent(accountAlias: string, region: string, resourceId: string) {
    return this.read(intentKey(target({ accountAlias, region, resourceId })), { parse: parseWorkloadIntent });
  }
  async putTrustedStandingPolicy(policy: StandingPolicy) {
    const parsed = StandingPolicySchema.parse(policy);
    await this.overwrite(policyKey(parsed.standingPolicyId), parsed);
  }
  getTrustedStandingPolicy(id: string) { return this.read(policyKey(id), StandingPolicySchema); }
  async putTrustedActorIdentity(actor: AuthenticatedActor) {
    const parsed = AuthenticatedActorSchema.parse(actor);
    await this.overwrite(actorKey(parsed.actorId), parsed);
  }
  getTrustedActorIdentity(id: string) { return this.read(actorKey(id), AuthenticatedActorSchema); }

  async putPrivateCallbackTokenDigest(id: string, digest: string) {
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('Invalid callback digest');
    await this.tx([this.put(key('CALLBACK#' + id), digest, null)]);
  }
  async verifyPrivateCallbackTokenDigest(id: string, digest: string) {
    return (await this.read(key('CALLBACK#' + id), { parse: (v) => String(v) })) === digest;
  }
  async revokePrivateCallbackToken(id: string) {
    await this.scoped(() => this.client.send(new DeleteItemCommand({ TableName: this.table, Key: wireKey(key('CALLBACK#' + id)) })));
  }

  async putApprovalIfAbsent(record: DurableApprovalRecord) {
    const parsed = DurableApprovalRecordSchema.parse(record);
    await this.tx([this.put(approvalKey(parsed.proposalId), parsed, null)]);
  }
  getApproval(id: string) { return this.read(approvalKey(id), DurableApprovalRecordSchema); }
  async transitionApprovalAndEnqueueOutbox(p: Args<'transitionApprovalAndEnqueueOutbox'>) {
    const current = await this.getApproval(p.proposalId);
    if (!current || current.version !== p.expectedVersion || current.status !== 'PENDING' ||
        current.proposalDigest !== p.expectedDigest || current.executionId !== p.expectedExecutionId) return fail('approval');
    const approval = DurableApprovalRecordSchema.parse({ ...current, version: current.version + 1,
      status: p.nextStatus, actorId: p.actorId, actorAccountAlias: p.actorAccountAlias,
      actorExpectedAwsAccountId: p.actorExpectedAwsAccountId, decision: p.decision,
      decidedAtUtc: p.decidedAtUtc, consumedOperationKey: p.consumedOperationKey });
    const outboxItem = ApprovalOutboxRecordSchema.parse(p.outboxItem);
    if (outboxItem.proposalId !== p.proposalId || outboxItem.proposalDigest !== p.expectedDigest ||
        outboxItem.executionId !== p.expectedExecutionId) return fail('outbox binding');
    await this.tx([
      this.put(approvalKey(p.proposalId), approval, current),
      this.put(outboxKey(outboxItem.outboxId), outboxItem, null),
      this.put(key('OUTBOX#' + p.proposalId, 'ITEM#' + outboxItem.outboxId), outboxItem, null),
    ]);
    return { approval, outboxItem };
  }
  getOutboxItem(id: string) { return this.read(outboxKey(id), ApprovalOutboxRecordSchema); }
  async listPendingOutboxItems(id: string) {
    return (await this.query('OUTBOX#' + id, ApprovalOutboxRecordSchema, 'ITEM#'))
      .filter(item => item.deliveryStatus === 'PENDING_CALLBACK');
  }
  async markOutboxDeliveredConditionally(id: string, expectedVersion: number, deliveredAtUtc: string) {
    const current = await this.getOutboxItem(id);
    if (!current || current.version !== expectedVersion || current.deliveryStatus !== 'PENDING_CALLBACK') return fail('outbox delivery');
    const next = ApprovalOutboxRecordSchema.parse({ ...current, version: current.version + 1,
      deliveryStatus: 'DELIVERED', attemptCount: current.attemptCount + 1, deliveredAtUtc });
    await this.tx([
      this.put(outboxKey(id), next, current),
      this.put(key('OUTBOX#' + current.proposalId, 'ITEM#' + id), next, current),
    ]);
    return next;
  }

  async putUndoApprovalIfAbsent(record: DurableUndoApprovalRecord) {
    const parsed = DurableUndoApprovalRecordSchema.parse(record);
    await this.tx([this.put(undoKey(parsed.undoProposalId), parsed, null)]);
  }
  getUndoApproval(id: string) { return this.read(undoKey(id), DurableUndoApprovalRecordSchema); }
  async transitionUndoApprovalConditionally(p: Args<'transitionUndoApprovalConditionally'>) {
    const current = await this.getUndoApproval(p.undoProposalId);
    if (!current || current.version !== p.expectedVersion || current.status !== 'PENDING' ||
        current.undoDigest !== p.expectedUndoDigest) return fail('undo approval');
    const next = DurableUndoApprovalRecordSchema.parse({ ...current, version: current.version + 1,
      status: p.nextStatus, actorId: p.actorId, actorAccountAlias: p.actorAccountAlias,
      actorExpectedAwsAccountId: p.actorExpectedAwsAccountId, decidedAtUtc: p.decidedAtUtc,
      consumedUndoOperationKey: p.consumedUndoOperationKey });
    await this.tx([this.put(undoKey(p.undoProposalId), next, current)]);
    return next;
  }

  getTargetLock(id: string) { return this.read(lockKey(id), TargetLockRecordSchema); }
  private async changeLock(id: string, current: TargetLockRecord | null, next: unknown) {
    const parsed = TargetLockRecordSchema.parse(next);
    await this.tx([this.put(lockKey(id), parsed, current)]);
    return parsed;
  }
  async acquireTargetLock(p: Args<'acquireTargetLock'>) {
    const current = await this.getTargetLock(p.targetKey);
    if (current?.heldDueToUncertainty) throw new TargetWriteHoldError(p.targetKey, current.holdReason ?? 'Uncertain state');
    if (current && current.activeOperationKey !== null) return fail('acquire target');
    return this.changeLock(p.targetKey, current, { schemaVersion: SCHEMA_VERSION_V1, ...lockKey(p.targetKey),
      version: (current?.version ?? 0) + 1, targetKey: p.targetKey, activeOperationKey: p.operationKey,
      heldDueToUncertainty: false, holdOperationKey: null, holdReason: null, lockedAtUtc: p.nowUtc, updatedAtUtc: p.nowUtc });
  }
  async releaseTargetLock(p: Args<'releaseTargetLock'>) {
    const current = await this.getTargetLock(p.targetKey);
    if (!current || current.activeOperationKey !== p.operationKey || current.heldDueToUncertainty) return fail('release target');
    return this.changeLock(p.targetKey, current, { ...current, version: current.version + 1, activeOperationKey: null,
      lockedAtUtc: null, updatedAtUtc: p.nowUtc });
  }
  async setTargetHold(p: Args<'setTargetHold'>) {
    const current = await this.getTargetLock(p.targetKey);
    if (current && ((current.activeOperationKey && current.activeOperationKey !== p.operationKey) ||
        (current.holdOperationKey && current.holdOperationKey !== p.operationKey))) return fail('set hold');
    return this.changeLock(p.targetKey, current, { schemaVersion: SCHEMA_VERSION_V1, ...lockKey(p.targetKey),
      version: (current?.version ?? 0) + 1, targetKey: p.targetKey, activeOperationKey: null,
      heldDueToUncertainty: true, holdOperationKey: p.operationKey, holdReason: p.reason, lockedAtUtc: null, updatedAtUtc: p.nowUtc });
  }
  async clearTargetHoldOnVerifiedRecovery(p: Args<'clearTargetHoldOnVerifiedRecovery'>) {
    const current = await this.getTargetLock(p.targetKey);
    if (!current || !current.heldDueToUncertainty || current.holdOperationKey !== p.operationKey ||
        current.version !== p.expectedVersion) return fail('clear hold');
    return this.changeLock(p.targetKey, current, { ...current, version: current.version + 1,
      heldDueToUncertainty: false, holdOperationKey: null, holdReason: null, updatedAtUtc: p.nowUtc });
  }

  async reserveOperationIfAbsent(record: OperationRecord) {
    const parsed = OperationRecordSchema.parse(record);
    await this.tx([this.put(operationKey(parsed.operationKey), parsed, null),
      this.put(key('IDEMPOTENCY#' + parsed.idempotencyKey), parsed.operationKey, null)]);
  }
  getOperation(id: string) { return this.read(operationKey(id), OperationRecordSchema); }
  async getOperationByIdempotencyKey(id: string) {
    const operation = await this.read(key('IDEMPOTENCY#' + id), { parse: (v) => String(v) });
    return operation ? this.getOperation(operation) : null;
  }
  async updateOperationWithVersion(p: Args<'updateOperationWithVersion'>) {
    const current = await this.getOperation(p.operationKey);
    if (!current || current.version !== p.expectedVersion) return fail('operation version');
    const next = OperationRecordSchema.parse({ ...current, version: current.version + 1,
      status: p.nextStatus, afterConfig: p.afterConfig, updatedAtUtc: p.updatedAtUtc });
    const writes = [this.put(operationKey(p.operationKey), next, current)];
    if (p.nextStatus === 'DISPATCHED') {
      const g = p.dispatchGuard;
      const lock = await this.getTargetLock(current.targetKey);
      if (!g || current.status !== 'RESERVED' || !lock || lock.activeOperationKey !== current.operationKey ||
          lock.heldDueToUncertainty || current.proposalDryRun || g.controls.dryRun || g.controls.globalPause ||
          !g.actor && !g.standingPolicy || target(g.controls) !== current.targetKey ||
          target(g.intent) !== current.targetKey || Date.parse(p.updatedAtUtc) >= Date.parse(current.expiresAtUtc)) return fail('dispatch');
      writes.push(this.check(lockKey(current.targetKey), lock), this.check(controlKey(current.targetKey), g.controls),
        this.check(intentKey(current.targetKey), g.intent));
      if (g.actor) writes.push(this.check(actorKey(g.actor.actorId), g.actor));
      if (g.standingPolicy) writes.push(this.check(policyKey(g.standingPolicy.standingPolicyId), g.standingPolicy));
    }
    await this.tx(writes);
    return next;
  }

  async appendAuditEntryIfNextSequence(entry: DurableAuditEntry) {
    const parsed = DurableAuditEntrySchema.parse(entry);
    const headKey = key('AUDIT', 'HEAD');
    const head = await this.read(headKey, DurableAuditEntrySchema);
    if (parsed.sequence !== (head?.sequence ?? 0) + 1 || parsed.previousDigest !== (head?.entryDigest ?? GENESIS_AUDIT_DIGEST)) return fail('audit');
    await this.tx([this.put(headKey, parsed, head),
      this.put(key('AUDIT', 'ENTRY#' + String(parsed.sequence).padStart(16, '0')), parsed, null)]);
  }
  async listAuditEntries(scope?: Args<'listAuditEntries'>) {
    const entries = await this.query('AUDIT', DurableAuditEntrySchema, 'ENTRY#');
    return entries.filter(entry => (!scope?.accountAlias || entry.accountAlias === scope.accountAlias) &&
      (!scope?.region || entry.region === scope.region) && (!scope?.resourceId || entry.resourceId === scope.resourceId));
  }
  async saveExecutionSnapshotIfVersion(snapshot: StepFunctionsExecutionSnapshot, expectedVersion: number | null) {
    const parsed = StepFunctionsExecutionSnapshotSchema.parse(snapshot);
    const current = await this.getExecutionSnapshot(parsed.executionId);
    if ((current?.version ?? null) !== expectedVersion || parsed.version !== (expectedVersion ?? 0) + 1) return fail('execution version');
    await this.tx([this.put(executionKey(parsed.executionId), parsed, current)]);
  }
  getExecutionSnapshot(id: string) { return this.read(executionKey(id), StepFunctionsExecutionSnapshotSchema); }
}


/** Use this factory in deployed workers so the SDK pins a verified AWS identity. */
export function createAwsSdkDynamoDbResponseStore(params: {
  readonly tableName: string;
  readonly region: string;
  readonly expectedAwsAccountId: string;
  readonly sdkClient?: DynamoDBClient;
  readonly stsClientFactory?: StsCallerIdentityClientFactory;
}): AwsDynamoDbResponseStore {
  const region = parseWithBoundary('region', AwsRegionSchema, params.region);
  const account = parseWithBoundary('expectedAwsAccountId', AwsAccountIdSchema, params.expectedAwsAccountId);
  const client = params.sdkClient ?? new DynamoDBClient({ region, maxAttempts: 1 });
  const scoped = createSdkScopeExecutor({
    sdkClient: client as unknown as { readonly config: Record<string, unknown> },
    clientName: 'ResponseDynamoDbClient',
    expectedRegion: region, expectedAwsAccountId: account,
    maxAttempts: 1, stsClientFactory: params.stsClientFactory,
  });
  return new AwsDynamoDbResponseStore(client, params.tableName, scoped);
}
