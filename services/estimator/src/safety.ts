import {
  SCHEMA_VERSION_V1,
  UtcTimestampSchema,
  canonicalizeAuditForDigest,
  canonicalizeProposalForDigest,
  parseActionResult,
  parseAuditEntry,
  parseProposal,
  parseWithBoundary,
  parseWorkloadIntent,
  type ActionOutcome,
  type ActionResult,
  type AuditEntry,
  type Proposal,
  type WorkloadIntent,
} from '@credit-guard/contracts';
import { defaultSha256Hex } from './detector.js';

export const GENESIS_AUDIT_DIGEST = '0'.repeat(64);

export interface ObservedLambdaConfig {
  readonly reservedConcurrentExecutions: number | null;
  readonly configVersion: string;
}

export interface AuthorizationCheckParams {
  readonly proposal: unknown;
  readonly intent: unknown;
  readonly referenceUtc: string;
  readonly currentObservedConfig: ObservedLambdaConfig;
  readonly previousAuditDigest?: string;
  readonly sequence?: number;
  readonly correlationId?: string;
  readonly actorOrPolicyRef?: string;
  readonly sha256?: (input: string) => string;
}

export interface AuthorizationCheckResult {
  readonly actionResult: ActionResult;
  readonly auditEntry: AuditEntry;
}

function instantInProtectedWindow(
  referenceUtc: string,
  intent: WorkloadIntent,
): boolean {
  const t = Date.parse(referenceUtc);
  return intent.protectedWindows.some(
    (w) => t >= Date.parse(w.startUtc) && t < Date.parse(w.endUtc),
  );
}

export function evaluateActionAuthorization(
  params: AuthorizationCheckParams,
): AuthorizationCheckResult {
  const proposal: Proposal = parseProposal(params.proposal);
  const intent: WorkloadIntent = parseWorkloadIntent(params.intent);
  const referenceUtc = parseWithBoundary('referenceUtc', UtcTimestampSchema, params.referenceUtc);
  const sha256 = params.sha256 ?? defaultSha256Hex;
  const previousDigest = params.previousAuditDigest ?? GENESIS_AUDIT_DIGEST;
  const sequence = params.sequence ?? 1;
  const correlationId = params.correlationId ?? `corr-${proposal.proposalId}`;
  const actorOrPolicyRef = params.actorOrPolicyRef ?? proposal.policyVersion;

  const expectedDigest = sha256(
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

  let outcome: ActionOutcome;
  let reason: string;

  const isProtectedTarget =
    intent.protectionStatus === 'protected' ||
    intent.protectionStatus === 'guard-infrastructure' ||
    intent.protectionStatus === 'unmanaged' ||
    instantInProtectedWindow(referenceUtc, intent) ||
    !intent.optedInActions.includes(proposal.action);

  if (isProtectedTarget) {
    outcome = 'denied-protected';
    if (intent.protectionStatus === 'guard-infrastructure') {
      reason = "Denied (A01): Guard's own infrastructure is permanently protected from mutation.";
    } else if (intent.protectionStatus === 'protected') {
      reason = 'Denied (A01): Target workload is marked protected; state preserved unchanged.';
    } else if (instantInProtectedWindow(referenceUtc, intent)) {
      reason = 'Denied (A01): Target is inside an active protected live slot window; state preserved unchanged.';
    } else {
      reason = `Denied (A01): Target status '${intent.protectionStatus}' does not opt into '${proposal.action}'.`;
    }
  } else if (proposal.proposalDigest !== expectedDigest) {
    outcome = 'denied-digest-mismatch';
    reason = 'Denied: Proposal digest does not match canonical target/parameters/pre-state.';
  } else if (Date.parse(referenceUtc) >= Date.parse(proposal.expiresAtUtc)) {
    outcome = 'denied-expired';
    reason = `Denied: Proposal expired at ${proposal.expiresAtUtc}.`;
  } else {
    outcome = 'dry-run-no-mutation';
    reason =
      'Dry-run default active: proposal validated against policy and protection checks with zero AWS mutation.';
  }

  const unchangedConfig = {
    reservedConcurrentExecutions: params.currentObservedConfig.reservedConcurrentExecutions,
    configVersion: params.currentObservedConfig.configVersion,
  };

  const actionResult = parseActionResult({
    schemaVersion: SCHEMA_VERSION_V1,
    operationKey: `op-${proposal.proposalId}-${sequence}`,
    proposalId: proposal.proposalId,
    proposalDigest: proposal.proposalDigest,
    outcome,
    authorized: false,
    mutated: false,
    unchangedStateConfirmed: true,
    observedBeforeConfig: unchangedConfig,
    observedAfterConfig: unchangedConfig,
    reason,
    evaluatedAtUtc: referenceUtc,
  });

  const entryDigest = sha256(
    canonicalizeAuditForDigest({
      sequence,
      correlationId,
      accountAlias: proposal.accountAlias,
      region: proposal.region,
      resourceId: proposal.resourceId,
      actorOrPolicyRef,
      proposalDigest: proposal.proposalDigest,
      previousDigest,
      outcome,
      reason,
      recordedAtUtc: referenceUtc,
    }),
  );

  const auditEntry = parseAuditEntry({
    schemaVersion: SCHEMA_VERSION_V1,
    sequence,
    correlationId,
    accountAlias: proposal.accountAlias,
    region: proposal.region,
    resourceId: proposal.resourceId,
    actorOrPolicyRef,
    proposalDigest: proposal.proposalDigest,
    previousDigest,
    entryDigest,
    outcome,
    reason,
    recordedAtUtc: referenceUtc,
  });

  return { actionResult, auditEntry };
}
