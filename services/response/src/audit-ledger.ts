import { createHash } from 'node:crypto';
import {
  canonicalizeDurableAuditForDigest,
  parseDurableAuditEntry,
  SCHEMA_VERSION_V1,
  type DurableAuditEntry,
  type MfaAssurance,
  type ResponseOutcome,
  type ResponseVerificationState,
} from '@credit-guard/contracts';
import { GENESIS_AUDIT_DIGEST, type DynamoDbResponseStore } from './dynamodb-store.js';

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

export async function appendDurableAuditEntry(params: {
  readonly store: DynamoDbResponseStore;
  readonly correlationId: string;
  readonly accountAlias: string;
  readonly region: string;
  readonly resourceId: string;
  readonly actorOrPolicyRef: string;
  readonly phase: DurableAuditEntry['phase'];
  readonly operationKey: string;
  readonly proposalDigest: string;
  readonly outcome: ResponseOutcome;
  readonly verificationState: ResponseVerificationState;
  readonly mfaAssurance?: MfaAssurance;
  readonly reason: string;
  readonly recordedAtUtc: string;
  readonly sha256?: (input: string) => string;
}): Promise<DurableAuditEntry> {
  const hashFn = params.sha256 ?? sha256Hex;
  const existing = await params.store.listAuditEntries();
  const previous = existing[existing.length - 1];
  const sequence = previous ? previous.sequence + 1 : 1;
  const previousDigest = previous ? previous.entryDigest : GENESIS_AUDIT_DIGEST;

  const entryDigest = hashFn(
    canonicalizeDurableAuditForDigest({
      sequence,
      correlationId: params.correlationId,
      accountAlias: params.accountAlias,
      region: params.region,
      resourceId: params.resourceId,
      actorOrPolicyRef: params.actorOrPolicyRef,
      phase: params.phase,
      operationKey: params.operationKey,
      proposalDigest: params.proposalDigest,
      previousDigest,
      outcome: params.outcome,
      verificationState: params.verificationState,
      ...(params.mfaAssurance !== undefined ? { mfaAssurance: params.mfaAssurance } : {}),
      reason: params.reason,
      recordedAtUtc: params.recordedAtUtc,
    }),
  );

  const entry = parseDurableAuditEntry({
    schemaVersion: SCHEMA_VERSION_V1,
    sequence,
    correlationId: params.correlationId,
    accountAlias: params.accountAlias,
    region: params.region,
    resourceId: params.resourceId,
    actorOrPolicyRef: params.actorOrPolicyRef,
    phase: params.phase,
    operationKey: params.operationKey,
    proposalDigest: params.proposalDigest,
    previousDigest,
    entryDigest,
    outcome: params.outcome,
    verificationState: params.verificationState,
    ...(params.mfaAssurance !== undefined ? { mfaAssurance: params.mfaAssurance } : {}),
    reason: params.reason,
    recordedAtUtc: params.recordedAtUtc,
  });

  await params.store.appendAuditEntryIfNextSequence(entry);
  return entry;
}

export interface AuditChainVerificationResult {
  readonly valid: boolean;
  readonly verifiedCount: number;
  readonly headDigest: string;
  readonly errors: readonly string[];
}

export function verifyAuditChain(
  entries: readonly DurableAuditEntry[],
  options?: {
    readonly expectedCheckpointDigest?: string;
    readonly sha256?: (input: string) => string;
  },
): AuditChainVerificationResult {
  const hashFn = options?.sha256 ?? sha256Hex;
  const errors: string[] = [];
  let expectedPreviousDigest = GENESIS_AUDIT_DIGEST;
  let expectedSequence = 1;

  for (const entry of entries) {
    if (entry.sequence !== expectedSequence) {
      errors.push(
        `Sequence mismatch at entry ${entry.sequence}: expected ${expectedSequence}`,
      );
    }
    if (entry.previousDigest !== expectedPreviousDigest) {
      errors.push(
        `Chain link mismatch at sequence ${entry.sequence}: previousDigest does not match prior entryDigest`,
      );
    }
    const recomputedDigest = hashFn(
      canonicalizeDurableAuditForDigest({
        sequence: entry.sequence,
        correlationId: entry.correlationId,
        accountAlias: entry.accountAlias,
        region: entry.region,
        resourceId: entry.resourceId,
        actorOrPolicyRef: entry.actorOrPolicyRef,
        phase: entry.phase,
        operationKey: entry.operationKey,
        proposalDigest: entry.proposalDigest,
        previousDigest: entry.previousDigest,
        outcome: entry.outcome,
        verificationState: entry.verificationState,
        ...(entry.mfaAssurance !== undefined ? { mfaAssurance: entry.mfaAssurance } : {}),
        reason: entry.reason,
        recordedAtUtc: entry.recordedAtUtc,
      }),
    );
    if (entry.entryDigest !== recomputedDigest) {
      errors.push(
        `Tampered audit entry at sequence ${entry.sequence}: stored entryDigest does not match canonical hash`,
      );
    }
    expectedPreviousDigest = entry.entryDigest;
    expectedSequence += 1;
  }

  const headDigest =
    entries.length > 0 ? entries[entries.length - 1]!.entryDigest : GENESIS_AUDIT_DIGEST;

  if (
    options?.expectedCheckpointDigest !== undefined &&
    headDigest !== options.expectedCheckpointDigest
  ) {
    errors.push(
      `Checkpoint mismatch: headDigest=${headDigest} != expected=${options.expectedCheckpointDigest}`,
    );
  }

  return {
    valid: errors.length === 0,
    verifiedCount: entries.length,
    headDigest,
    errors,
  };
}
