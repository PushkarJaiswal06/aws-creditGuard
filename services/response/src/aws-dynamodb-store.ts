import {
  DeleteItemCommand, GetItemCommand, PutItemCommand, QueryCommand, TransactWriteItemsCommand,
  type AttributeValue, DynamoDBClient, type TransactWriteItem,
} from '@aws-sdk/client-dynamodb';
import {
  canonicalJson, AwsRegionSchema, parseWithBoundary, ApprovalOutboxRecordSchema, AuthenticatedActorSchema,
  DurableApprovalRecordSchema, DurableAuditEntrySchema, DurableUndoApprovalRecordSchema,
  FollowUpQueueSampleSchema, FollowUpTelemetrySampleSchema,
  FleetRegistrySchema, OperatorSettingsSchema, IncidentRevisionRecordSchema, IncidentWakeLeaseSchema, InvestigationResultRecordSchema, OperationRecordSchema, PrivateCallbackRecordSchema, ResponseControlStateSchema, StandingPolicySchema,
  StepFunctionsExecutionSnapshotSchema, TargetLockRecordSchema, parseFunding, parsePriceCatalog, parseWorkloadIntent, SCHEMA_VERSION_V1,
  type ApprovalOutboxRecord, type DurableApprovalRecord, type DurableAuditEntry, type DurableUndoApprovalRecord,
  type FleetRegistry, type OperatorSettings, type FollowUpQueueSample, type FollowUpTelemetrySample, type Funding, type IncidentRevisionRecord, type IncidentWakeLease, type InvestigationResultRecord, type OperationRecord, type PriceCatalog,
  type PrivateCallbackRecord, type ResponseControlState, type AuthenticatedActor, type StandingPolicy,
  type StepFunctionsExecutionSnapshot, type TargetLockRecord, type WorkloadIntent,
} from '@credit-guard/contracts';
import { AwsAccountIdSchema, createSdkScopeExecutor, type StsCallerIdentityClientFactory } from '@credit-guard/collectors';
import { Ec2CaseRecordSchema, Ec2InventoryViewSchema, type Ec2CaseRecord, type Ec2InventoryView } from './ec2-case-schema.js';
import { BedrockSpendAlertSchema, BedrockSpendViewSchema, type BedrockSpendAlert, type BedrockSpendView } from './bedrock-spend.js';
import { buildTargetKey, ConditionalCheckFailedError, GENESIS_AUDIT_DIGEST, TargetWriteHoldError, type DynamoDbResponseStore, type ExecutionHandoffRecord } from './dynamodb-store.js';

type Key = { pk: string; sk: string };
type Args<K extends keyof DynamoDbResponseStore> = Parameters<NonNullable<DynamoDbResponseStore[K]>>[0];
type Parser<T> = { parse(input: unknown): T };
const key = (pk: string, sk = 'RECORD'): Key => ({ pk, sk });
const wireKey = (k: Key): Record<string, AttributeValue> => ({ pk: { S: k.pk }, sk: { S: k.sk } });
const target = (state: { accountAlias: string; region: string; resourceId: string }) => buildTargetKey({ ...state, service: 'aws-lambda' });
const controlKey = (scope: string) => key('CONTROL#' + scope);
const intentKey = (scope: string) => key('INTENT#' + scope);
const fleetKey = (accountAlias: string, region: string) => key(`FLEET#${accountAlias}::${region}`);
const actorKey = (id: string) => key('ACTOR#' + id);
const settingsKey = (accountAlias: string, actorId: string) => key(`SETTINGS#${accountAlias}::${actorId}`);
const ec2Pk = (accountAlias: string, region: string) => `EC2#${accountAlias}::${region}`;
const bedrockPk = (accountAlias: string, region: string) => `BEDROCK#${accountAlias}::${region}`;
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

  private del(k: Key, previous: unknown): TransactWriteItem {
    return { Delete: { TableName: this.table, Key: wireKey(k), ...this.condition(previous) } };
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

  private async query<T>(pk: string, parser: Parser<T>, prefix?: string, limit?: number): Promise<T[]> {
    const rows: T[] = [];
    let cursor: Record<string, AttributeValue> | undefined;
    do {
      const response = await this.scoped(() => this.client.send(new QueryCommand({
        TableName: this.table, ConsistentRead: true,
        KeyConditionExpression: prefix ? 'pk = :pk AND begins_with(sk, :prefix)' : 'pk = :pk',
        ExpressionAttributeValues: { ':pk': { S: pk }, ...(prefix ? { ':prefix': { S: prefix } } : {}) },
        ...(limit ? { Limit: Math.max(1, limit - rows.length) } : {}),
        ExclusiveStartKey: cursor,
      })));
      for (const item of response.Items ?? []) rows.push(parser.parse(decode(item)));
      cursor = response.LastEvaluatedKey;
    } while (cursor && Object.keys(cursor).length > 0 && (!limit || rows.length < limit));
    return limit ? rows.slice(0, limit) : rows;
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
  async putTrustedFleetRegistry(registry: FleetRegistry) {
    const parsed = FleetRegistrySchema.parse(registry);
    await this.overwrite(fleetKey(parsed.accountAlias, parsed.region), parsed);
  }
  getTrustedFleetRegistry(accountAlias: string, region: string) {
    return this.read(fleetKey(accountAlias, region), FleetRegistrySchema);
  }
  async putOperatorSettings(settings: OperatorSettings) {
    const parsed = OperatorSettingsSchema.parse(settings);
    await this.overwrite(settingsKey(parsed.accountAlias, parsed.actorId), parsed);
  }
  getOperatorSettings(accountAlias: string, actorId: string) {
    return this.read(settingsKey(accountAlias, actorId), OperatorSettingsSchema);
  }
  async putBedrockSpendView(view: BedrockSpendView) {
    const parsed = BedrockSpendViewSchema.parse(view);
    await this.overwrite(key(bedrockPk(parsed.accountAlias, parsed.region), 'VIEW'), parsed);
  }
  getBedrockSpendView(accountAlias: string, region: string) {
    return this.read(key(bedrockPk(accountAlias, region), 'VIEW'), BedrockSpendViewSchema);
  }
  async putBedrockAlertIfAbsent(alert: BedrockSpendAlert) {
    const parsed = BedrockSpendAlertSchema.parse(alert);
    try {
      await this.tx([this.put(key(bedrockPk(parsed.accountAlias, parsed.region), 'ALERT#' + parsed.alertId), parsed, null)]);
      return true;
    } catch (error) {
      if (error instanceof ConditionalCheckFailedError) return false;
      throw error;
    }
  }
  async listBedrockAlerts(accountAlias: string, region: string) {
    const rows = await this.query(bedrockPk(accountAlias, region), BedrockSpendAlertSchema, 'ALERT#');
    return rows.sort((a, b) => b.raisedAtUtc.localeCompare(a.raisedAtUtc)).slice(0, 20);
  }
  async putEc2InventoryView(view: Ec2InventoryView) {
    const parsed = Ec2InventoryViewSchema.parse(view);
    await this.overwrite(key(ec2Pk(parsed.accountAlias, parsed.region), 'INV#' + parsed.resourceId), parsed);
  }
  listEc2InventoryViews(accountAlias: string, region: string) {
    return this.query(ec2Pk(accountAlias, region), Ec2InventoryViewSchema, 'INV#');
  }
  async putEc2CaseIfAbsent(record: Ec2CaseRecord) {
    const parsed = Ec2CaseRecordSchema.parse(record);
    await this.tx([this.put(key(ec2Pk(parsed.accountAlias, parsed.region), 'CASE#' + parsed.caseId), parsed, null)]);
  }
  getEc2Case(accountAlias: string, region: string, caseId: string) {
    return this.read(key(ec2Pk(accountAlias, region), 'CASE#' + caseId), Ec2CaseRecordSchema);
  }
  async replaceEc2CaseConditionally(previous: Ec2CaseRecord, next: Ec2CaseRecord) {
    const parsed = Ec2CaseRecordSchema.parse(next);
    if (parsed.caseId !== previous.caseId || parsed.version !== previous.version + 1) return fail('ec2 case version');
    await this.tx([this.put(key(ec2Pk(previous.accountAlias, previous.region), 'CASE#' + previous.caseId), parsed, previous)]);
  }
  async listEc2Cases(accountAlias: string, region: string) {
    const rows = await this.query(ec2Pk(accountAlias, region), Ec2CaseRecordSchema, 'CASE#');
    return rows.sort((a, b) => a.createdAtUtc.localeCompare(b.createdAtUtc));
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

  async putPrivateCallbackRecord(record: PrivateCallbackRecord) {
    const parsed = PrivateCallbackRecordSchema.parse(record);
    await this.tx([this.put(key('CALLBACK#' + parsed.executionId, 'PHASE#' + parsed.phase), parsed, null)]);
  }
  getPrivateCallbackRecord(executionId: string, phase: 'execute' | 'undo') {
    return this.read(key('CALLBACK#' + executionId, 'PHASE#' + phase), PrivateCallbackRecordSchema);
  }
  async consumePrivateCallbackRecordConditionally(p: Args<'consumePrivateCallbackRecordConditionally'>) {
    const k = key('CALLBACK#' + p.executionId, 'PHASE#' + p.phase);
    const current = await this.read(k, PrivateCallbackRecordSchema);
    if (!current || current.version !== p.expectedVersion || current.consumed) return fail('private callback');
    const next = PrivateCallbackRecordSchema.parse({ ...current, version: current.version + 1, consumed: true });
    await this.tx([this.put(k, next, current)]);
    return next;
  }

  async putTrustedPriceCatalog(catalog: PriceCatalog) {
    const parsed = parsePriceCatalog(catalog);
    await this.overwrite(key('PRICE#' + parsed.priceVersion), parsed);
  }
  getTrustedPriceCatalog(priceVersion: string) {
    return this.read(key('PRICE#' + priceVersion), { parse: parsePriceCatalog });
  }
  async putTrustedFundingSnapshot(funding: Funding) {
    const parsed = parseFunding(funding);
    await this.overwrite(key('FUNDING#' + parsed.accountAlias), parsed);
  }
  getTrustedFundingSnapshot(accountAlias: string) {
    return this.read(key('FUNDING#' + accountAlias), { parse: parseFunding });
  }

  async putLiveTelemetrySample(sample: FollowUpTelemetrySample) {
    const parsed = FollowUpTelemetrySampleSchema.parse(sample);
    const scope = target(parsed);
    await this.tx([this.put(key('TELEMETRY#' + scope, 'SAMPLE#' + parsed.windowEndUtc), parsed, null)]);
  }
  async getLatestLiveTelemetrySample(accountAlias: string, region: string, resourceId: string) {
    const rows = await this.query('TELEMETRY#' + target({ accountAlias, region, resourceId }), FollowUpTelemetrySampleSchema, 'SAMPLE#');
    return rows.length > 0 ? rows[rows.length - 1]! : null;
  }
  async getLatestLiveTelemetrySampleBefore(p: {
    readonly accountAlias: string;
    readonly region: string;
    readonly resourceId: string;
    readonly beforeUtc: string;
  }) {
    const rows = await this.query(
      'TELEMETRY#' + target({ accountAlias: p.accountAlias, region: p.region, resourceId: p.resourceId }),
      FollowUpTelemetrySampleSchema,
      'SAMPLE#',
    );
    const beforeMs = Date.parse(p.beforeUtc);
    const eligible = rows
      .filter((s) => Date.parse(s.windowEndUtc) <= beforeMs)
      .sort((a, b) => Date.parse(a.windowEndUtc) - Date.parse(b.windowEndUtc));
    return eligible.length > 0 ? eligible[eligible.length - 1]! : null;
  }
  async putPreActionTelemetryBaseline(opKey: string, sample: FollowUpTelemetrySample) {
    const parsed = FollowUpTelemetrySampleSchema.parse(sample);
    const scope = target(parsed);
    try {
      await this.tx([this.put(key('TELEMETRY#' + scope, 'PRE#' + opKey), parsed, null)]);
    } catch (err) {
      if (!(err instanceof ConditionalCheckFailedError)) throw err;
    }
  }
  getPreActionTelemetryBaseline(p: {
    readonly accountAlias: string;
    readonly region: string;
    readonly resourceId: string;
    readonly operationKey: string;
  }) {
    return this.read(
      key('TELEMETRY#' + target({ accountAlias: p.accountAlias, region: p.region, resourceId: p.resourceId }), 'PRE#' + p.operationKey),
      FollowUpTelemetrySampleSchema,
    );
  }
  async putLiveQueueSample(sample: FollowUpQueueSample) {
    const parsed = FollowUpQueueSampleSchema.parse(sample);
    const scope = target(parsed);
    await this.tx([this.put(key('QUEUE#' + scope, 'SAMPLE#' + parsed.observedAtUtc), parsed, null)]);
  }
  async getRecentLiveQueueSamples(accountAlias: string, region: string, resourceId: string, limit = 2) {
    const rows = await this.query('QUEUE#' + target({ accountAlias, region, resourceId }), FollowUpQueueSampleSchema, 'SAMPLE#');
    return rows.slice(Math.max(0, rows.length - limit));
  }

  async transitionUndoApprovalAndEnqueueOutbox(p: {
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
  }) {
    const current = await this.getUndoApproval(p.undoProposalId);
    if (!current || current.version !== p.expectedVersion || current.status !== 'PENDING' ||
        current.undoDigest !== p.expectedUndoDigest) return fail('undo approval');
    const next = DurableUndoApprovalRecordSchema.parse({ ...current, version: current.version + 1,
      status: p.nextStatus, actorId: p.actorId, actorAccountAlias: p.actorAccountAlias,
      actorExpectedAwsAccountId: p.actorExpectedAwsAccountId, decidedAtUtc: p.decidedAtUtc,
      consumedUndoOperationKey: p.consumedUndoOperationKey });
    const outboxItem = ApprovalOutboxRecordSchema.parse(p.outboxItem);
    await this.tx([
      this.put(undoKey(p.undoProposalId), next, current),
      this.put(outboxKey(outboxItem.outboxId), outboxItem, null),
      this.put(key('OUTBOX#' + outboxItem.proposalId, 'ITEM#' + outboxItem.outboxId), outboxItem, null),
      this.put(key('OUTBOX_PENDING', 'ITEM#' + outboxItem.createdAtUtc + '#' + outboxItem.outboxId), outboxItem, null),
    ]);
    return { approval: next, outboxItem };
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
      actorExpectedAwsAccountId: p.actorExpectedAwsAccountId,
      ...(p.mfaAssurance !== undefined ? { mfaAssurance: p.mfaAssurance } : {}),
      decision: p.decision,
      decidedAtUtc: p.decidedAtUtc, consumedOperationKey: p.consumedOperationKey });
    const outboxItem = ApprovalOutboxRecordSchema.parse(p.outboxItem);
    if (outboxItem.proposalId !== p.proposalId || outboxItem.proposalDigest !== p.expectedDigest ||
        outboxItem.executionId !== p.expectedExecutionId) return fail('outbox binding');
    await this.tx([
      this.put(approvalKey(p.proposalId), approval, current),
      this.put(outboxKey(outboxItem.outboxId), outboxItem, null),
      this.put(key('OUTBOX#' + p.proposalId, 'ITEM#' + outboxItem.outboxId), outboxItem, null),
      this.put(key('OUTBOX_PENDING', 'ITEM#' + outboxItem.createdAtUtc + '#' + outboxItem.outboxId), outboxItem, null),
    ]);
    return { approval, outboxItem };
  }
  getOutboxItem(id: string) { return this.read(outboxKey(id), ApprovalOutboxRecordSchema); }
  async putOutboxItemIfAbsent(item: ApprovalOutboxRecord) {
    const parsed = ApprovalOutboxRecordSchema.parse(item);
    await this.tx([
      this.put(outboxKey(parsed.outboxId), parsed, null),
      this.put(key('OUTBOX#' + parsed.proposalId, 'ITEM#' + parsed.outboxId), parsed, null),
      this.put(key('OUTBOX_PENDING', 'ITEM#' + parsed.createdAtUtc + '#' + parsed.outboxId), parsed, null),
    ]);
  }
  async listPendingOutboxItems(id: string) {
    return (await this.query('OUTBOX#' + id, ApprovalOutboxRecordSchema, 'ITEM#'))
      .filter(item => item.deliveryStatus === 'PENDING_CALLBACK');
  }
  async listAllPendingOutboxItems(limit = 25) {
    return (await this.query('OUTBOX_PENDING', ApprovalOutboxRecordSchema, 'ITEM#', limit))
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
      this.del(key('OUTBOX_PENDING', 'ITEM#' + current.createdAtUtc + '#' + id), current),
    ]);
    return next;
  }
  async claimOutboxDispatchConditionally(id: string, expectedVersion: number, claimedAtUtc: string) {
    const current = await this.getOutboxItem(id);
    if (!current || current.version !== expectedVersion || current.deliveryStatus !== 'PENDING_CALLBACK') return fail('claim outbox');
    const next = ApprovalOutboxRecordSchema.parse({ ...current, version: current.version + 1, dispatchClaimedAtUtc: claimedAtUtc });
    await this.tx([
      this.put(outboxKey(id), next, current),
      this.put(key('OUTBOX#' + current.proposalId, 'ITEM#' + id), next, current),
    ]);
    return next;
  }
  async recordOutboxAttemptFailureConditionally(p: Args<'recordOutboxAttemptFailureConditionally'>) {
    const current = await this.getOutboxItem(p.outboxId);
    if (!current || current.version !== p.expectedVersion || current.deliveryStatus !== 'PENDING_CALLBACK') return fail('outbox failure');
    const next = ApprovalOutboxRecordSchema.parse({
      ...current, version: current.version + 1, attemptCount: current.attemptCount + 1,
      deliveryStatus: p.deadLetter ? 'DEAD_LETTERED' : 'PENDING_CALLBACK', lastError: p.errorMessage.slice(0, 240),
    });
    const writes = [
      this.put(outboxKey(p.outboxId), next, current),
      this.put(key('OUTBOX#' + current.proposalId, 'ITEM#' + p.outboxId), next, current),
    ];
    if (p.deadLetter) {
      writes.push(this.del(key('OUTBOX_PENDING', 'ITEM#' + current.createdAtUtc + '#' + p.outboxId), current));
    }
    await this.tx(writes);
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

  async putIncidentRevisionIfNext(record: IncidentRevisionRecord) {
    const parsed = IncidentRevisionRecordSchema.parse(record);
    const latestKey = key('INCIDENT#' + parsed.incidentId, 'REV#LATEST');
    const latest = await this.read(latestKey, IncidentRevisionRecordSchema);
    if (parsed.revision !== (latest?.revision ?? 0) + 1) return fail('incident revision');
    await this.tx([
      this.put(latestKey, parsed, latest),
      this.put(key('INCIDENT#' + parsed.incidentId, 'REV#' + String(parsed.revision).padStart(8, '0')), parsed, null),
      this.put(
        key(
          'INCIDENT#INDEX#' + target({ accountAlias: parsed.accountAlias, region: parsed.region, resourceId: parsed.resourceId }),
          parsed.incidentId,
        ),
        parsed,
        latest,
      ),
    ]);
  }
  getLatestIncidentRevision(incidentId: string) {
    return this.read(key('INCIDENT#' + incidentId, 'REV#LATEST'), IncidentRevisionRecordSchema);
  }
  async listLatestIncidentRevisions(scope?: {
    readonly accountAlias?: string;
    readonly region?: string;
    readonly resourceId?: string;
    readonly limit?: number;
  }) {
    if (!scope?.accountAlias || !scope?.region || !scope?.resourceId) {
      return [];
    }
    const rows = await this.query(
      'INCIDENT#INDEX#' + target({ accountAlias: scope.accountAlias, region: scope.region, resourceId: scope.resourceId }),
      IncidentRevisionRecordSchema,
    );
    rows.sort((a, b) => Date.parse(b.recordedAtUtc) - Date.parse(a.recordedAtUtc));
    return scope.limit ? rows.slice(0, Math.max(1, scope.limit)) : rows;
  }
  getInvestigationWakeLease(incidentId: string, revision: number) {
    return this.read(key('WAKE#' + incidentId, 'REV#' + String(revision).padStart(8, '0')), IncidentWakeLeaseSchema);
  }
  async acquireInvestigationWakeLease(p: Args<'acquireInvestigationWakeLease'>) {
    const k = key('WAKE#' + p.incidentId, 'REV#' + String(p.revision).padStart(8, '0'));
    const current = await this.getInvestigationWakeLease(p.incidentId, p.revision);
    const nowMs = Date.parse(p.nowUtc);
    if (current) {
      if (current.status === 'COMPLETED' || nowMs < Date.parse(current.leaseExpiresAtUtc)) return null;
    }
    const ttlMs = (p.leaseTtlSeconds ?? 60) * 1000;
    const next = IncidentWakeLeaseSchema.parse({
      schemaVersion: SCHEMA_VERSION_V1, ...k, version: (current?.version ?? 0) + 1,
      incidentId: p.incidentId, revision: p.revision, status: 'LEASED', leaseOwner: p.leaseOwner,
      leasedAtUtc: p.nowUtc, leaseExpiresAtUtc: new Date(nowMs + ttlMs).toISOString(),
      completedAtUtc: null, investigationSource: null, fallbackReason: null,
    });
    try {
      await this.tx([this.put(k, next, current)]);
      return next;
    } catch (err) {
      if (err instanceof ConditionalCheckFailedError) return null;
      throw err;
    }
  }
  async completeInvestigationWakeLease(p: Args<'completeInvestigationWakeLease'>) {
    const k = key('WAKE#' + p.incidentId, 'REV#' + String(p.revision).padStart(8, '0'));
    const current = await this.getInvestigationWakeLease(p.incidentId, p.revision);
    if (!current || current.version !== p.expectedVersion || current.status !== 'LEASED') return fail('wake lease');
    const next = IncidentWakeLeaseSchema.parse({
      ...current, version: current.version + 1, status: 'COMPLETED', completedAtUtc: p.completedAtUtc,
      investigationSource: p.investigationSource, fallbackReason: p.fallbackReason,
    });
    await this.tx([this.put(k, next, current)]);
    return next;
  }
  async putInvestigationResultIfAbsent(record: InvestigationResultRecord) {
    const parsed = InvestigationResultRecordSchema.parse(record);
    await this.tx([this.put(key('INVESTIGATION#' + parsed.incidentId, 'REV#' + String(parsed.revision).padStart(8, '0')), parsed, null)]);
  }
  getInvestigationResult(incidentId: string, revision: number) {
    return this.read(key('INVESTIGATION#' + incidentId, 'REV#' + String(revision).padStart(8, '0')), InvestigationResultRecordSchema);
  }
  async putExecutionHandoffIfAbsent(record: ExecutionHandoffRecord) {
    const revPad = String(record.revision).padStart(8, '0');
    const writes: TransactWriteItem[] = [
      this.put(key('WAKE#' + record.incidentId, 'HANDOFF#REV#' + revPad), record, null),
    ];
    if (record.notificationStatus === 'PENDING' || record.notificationStatus === 'RETRY_PENDING') {
      writes.push(this.put(key('WAKE#NOTIFY_PENDING', 'ITEM#' + record.incidentId + '#' + revPad), record, null));
    }
    await this.tx(writes);
  }
  async updateExecutionHandoffNotification(p: {
    readonly incidentId: string;
    readonly revision: number;
    readonly notificationStatus: 'PENDING' | 'SENT' | 'RETRY_PENDING';
    readonly notificationMessageId: string | null;
    readonly notificationLastError?: string | null;
    readonly updatedAtUtc: string;
  }): Promise<ExecutionHandoffRecord> {
    const revPad = String(p.revision).padStart(8, '0');
    const k = key('WAKE#' + p.incidentId, 'HANDOFF#REV#' + revPad);
    const current = await this.read(k, { parse: (v) => v as ExecutionHandoffRecord });
    if (!current) return fail('execution handoff notification');
    const next: ExecutionHandoffRecord = {
      ...current,
      notificationStatus: p.notificationStatus,
      notificationMessageId: p.notificationMessageId,
      notificationLastError: p.notificationLastError ?? null,
      notificationUpdatedAtUtc: p.updatedAtUtc,
    };
    const pendingKey = key('WAKE#NOTIFY_PENDING', 'ITEM#' + p.incidentId + '#' + revPad);
    const pendingExisting = await this.read(pendingKey, { parse: (v) => v as ExecutionHandoffRecord });
    await this.tx([
      this.put(k, next, current),
      this.put(pendingKey, next, pendingExisting),
    ]);
    return next;
  }
  async listPendingInvestigationNotifications(): Promise<readonly ExecutionHandoffRecord[]> {
    const rows = await this.query(
      'WAKE#NOTIFY_PENDING',
      { parse: (v) => v as ExecutionHandoffRecord },
      'ITEM#',
    );
    return rows.filter(
      (h) => h.notificationStatus === 'PENDING' || h.notificationStatus === 'RETRY_PENDING',
    );
  }
  getExecutionHandoff(incidentId: string, revision: number) {
    return this.read(
      key('WAKE#' + incidentId, 'HANDOFF#REV#' + String(revision).padStart(8, '0')),
      { parse: (v) => v as ExecutionHandoffRecord },
    );
  }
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
