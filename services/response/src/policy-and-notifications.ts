import {
  ContractValidationError,
  parseWithBoundary,
  StandingPolicySchema,
  UtcTimestampSchema,
  type DurableAuditEntry,
  type Incident,
  type Proposal,
  type StandingPolicy,
} from '@credit-guard/contracts';
import type { DynamoDbResponseStore } from './dynamodb-store.js';

export interface StandingPolicyOffer {
  readonly eligible: boolean;
  readonly cleanApprovalCount: number;
  readonly reason: string;
  readonly suggestedPolicy: Omit<
    StandingPolicy,
    'acceptedByActorId' | 'acceptedAtUtc' | 'revoked' | 'revokedAtUtc'
  > | null;
}

/**
 * Derives consecutive verified, eligible execute approvals strictly from scoped
 * durable audit entries. Any failed, held, denied, or conflicting execute/undo
 * resets the consecutive streak.
 */
export function deriveConsecutiveVerifiedApprovals(params: {
  readonly auditEntries: readonly DurableAuditEntry[];
  readonly accountAlias: string;
  readonly region: string;
  readonly resourceId: string;
}): number {
  const scoped = [...params.auditEntries]
    .filter(
      (entry) =>
        entry.accountAlias === params.accountAlias &&
        entry.region === params.region &&
        entry.resourceId === params.resourceId,
    )
    .sort((a, b) => a.sequence - b.sequence);

  let consecutive = 0;
  for (const entry of scoped) {
    if (entry.phase === 'execute') {
      if (entry.outcome === 'executed-verified' && entry.verificationState === 'verified-applied') {
        consecutive += 1;
      } else {
        consecutive = 0;
      }
    } else if (
      entry.outcome === 'held-ambiguous-write' ||
      entry.outcome === 'denied-owner-conflict'
    ) {
      consecutive = 0;
    }
  }
  return consecutive;
}

/**
 * FR-20: Offers a narrow, revocable, expiring standing policy only after >=3
 * consecutive verified execute outcomes derived from scoped durable audit records.
 * Never trusts a caller-supplied approval count.
 */
export function offerStandingPolicyAfterThreeApprovals(params: {
  readonly auditEntries: readonly DurableAuditEntry[];
  readonly standingPolicyId: string;
  readonly policyVersion: string;
  readonly accountAlias: string;
  readonly region: string;
  readonly resourceId: string;
  readonly minConcurrencyCap: number;
  readonly maxConcurrencyCap: number;
  readonly expiresAtUtc: string;
}): StandingPolicyOffer {
  const cleanApprovalCount = deriveConsecutiveVerifiedApprovals({
    auditEntries: params.auditEntries,
    accountAlias: params.accountAlias,
    region: params.region,
    resourceId: params.resourceId,
  });
  if (cleanApprovalCount < 3) {
    return {
      eligible: false,
      cleanApprovalCount,
      reason: `Standing policy requires >=3 consecutive verified executions from scoped audit history (observed ${cleanApprovalCount}).`,
      suggestedPolicy: null,
    };
  }
  return {
    eligible: true,
    cleanApprovalCount,
    reason: 'Eligible for bounded, revocable standing policy after 3 consecutive verified executions.',
    suggestedPolicy: {
      standingPolicyId: params.standingPolicyId,
      policyVersion: params.policyVersion,
      accountAlias: params.accountAlias,
      region: params.region,
      resourceId: params.resourceId,
      action: 'set-lambda-concurrency-cap',
      minConcurrencyCap: params.minConcurrencyCap,
      maxConcurrencyCap: params.maxConcurrencyCap,
      expiresAtUtc: params.expiresAtUtc,
    },
  };
}

/**
 * Loads scoped durable audit entries from the response store and evaluates
 * standing-policy eligibility without trusting client-supplied counters.
 */
export async function evaluateStandingPolicyEligibilityFromStore(params: {
  readonly store: DynamoDbResponseStore;
  readonly standingPolicyId: string;
  readonly policyVersion: string;
  readonly accountAlias: string;
  readonly region: string;
  readonly resourceId: string;
  readonly minConcurrencyCap: number;
  readonly maxConcurrencyCap: number;
  readonly expiresAtUtc: string;
}): Promise<StandingPolicyOffer> {
  const auditEntries = await params.store.listAuditEntries({
    accountAlias: params.accountAlias,
    region: params.region,
    resourceId: params.resourceId,
  });
  return offerStandingPolicyAfterThreeApprovals({
    auditEntries,
    standingPolicyId: params.standingPolicyId,
    policyVersion: params.policyVersion,
    accountAlias: params.accountAlias,
    region: params.region,
    resourceId: params.resourceId,
    minConcurrencyCap: params.minConcurrencyCap,
    maxConcurrencyCap: params.maxConcurrencyCap,
    expiresAtUtc: params.expiresAtUtc,
  });
}

/**
 * FR-20: Explicitly accepts and persists a bounded standing policy in DynamoDB.
 */
export async function acceptStandingPolicy(params: {
  readonly store: DynamoDbResponseStore;
  readonly policy: StandingPolicy;
}): Promise<StandingPolicy> {
  const parsed = StandingPolicySchema.parse({
    ...params.policy,
    revoked: false,
    revokedAtUtc: null,
  });
  await params.store.putTrustedStandingPolicy(parsed);
  return parsed;
}

/**
 * FR-20: Explicitly revokes a standing policy in DynamoDB so subsequent automation halts.
 */
export async function revokeStandingPolicy(params: {
  readonly store: DynamoDbResponseStore;
  readonly standingPolicyId: string;
  readonly revokedAtUtc: string;
}): Promise<StandingPolicy> {
  const nowUtc = parseWithBoundary('revokedAtUtc', UtcTimestampSchema, params.revokedAtUtc);
  const existing = await params.store.getTrustedStandingPolicy(params.standingPolicyId);
  if (!existing) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'StandingPolicyNotFound',
      `Standing policy '${params.standingPolicyId}' not found`,
      [{ path: 'standingPolicyId', message: 'Not found' }],
    );
  }
  const revoked = StandingPolicySchema.parse({
    ...existing,
    revoked: true,
    revokedAtUtc: nowUtc,
  });
  await params.store.putTrustedStandingPolicy(revoked);
  return revoked;
}

export interface TimedOptInBrakeEvaluation {
  readonly triggerBrake: boolean;
  readonly reason: string;
  readonly dryRun: boolean;
}

/**
 * FR-21: Evaluates an opted-in timed emergency brake after configured timeout,
 * always yielding to globalPause, dryRun, non-opted-in protection, or missing controls.
 */
export async function evaluateTimedOptInBrake(params: {
  readonly store: DynamoDbResponseStore;
  readonly accountAlias: string;
  readonly region: string;
  readonly resourceId: string;
  readonly elapsedSecondsSinceAlert: number;
  readonly brakeTimeoutSeconds: number;
  readonly nowUtc: string;
}): Promise<TimedOptInBrakeEvaluation> {
  parseWithBoundary('nowUtc', UtcTimestampSchema, params.nowUtc);
  const controls = await params.store.getTrustedControlState(
    params.accountAlias,
    params.region,
    params.resourceId,
  );
  const intent = await params.store.getTrustedWorkloadIntent(
    params.accountAlias,
    params.region,
    params.resourceId,
  );
  if (!controls || !intent) {
    return {
      triggerBrake: false,
      reason: 'Missing trusted controls or workload intent.',
      dryRun: true,
    };
  }
  if (controls.globalPause) {
    return {
      triggerBrake: false,
      reason: 'Global pause takes priority over timed opt-in brake.',
      dryRun: controls.dryRun,
    };
  }
  if (intent.protectionStatus !== 'opted-in' || controls.protectionStatus !== 'opted-in') {
    return {
      triggerBrake: false,
      reason: 'Only opted-in workloads may use the timed brake.',
      dryRun: controls.dryRun,
    };
  }
  if (!controls.emergencyBrakeEnabled) {
    return {
      triggerBrake: false,
      reason: 'Emergency brake is not enabled in trusted controls.',
      dryRun: controls.dryRun,
    };
  }
  if (controls.dryRun) {
    return {
      triggerBrake: false,
      reason: 'Dry-run mode active; brake previewed without mutation.',
      dryRun: true,
    };
  }
  if (params.elapsedSecondsSinceAlert < params.brakeTimeoutSeconds) {
    return {
      triggerBrake: false,
      reason: `Brake timeout not yet elapsed (${params.elapsedSecondsSinceAlert}s < ${params.brakeTimeoutSeconds}s).`,
      dryRun: false,
    };
  }
  return {
    triggerBrake: true,
    reason: 'Timed opt-in brake eligible after timeout and fresh control checks.',
    dryRun: false,
  };
}

export interface IncidentNotificationPayload {
  readonly channel: 'dashboard' | 'email' | 'chat';
  readonly incidentId: string;
  readonly deduplicationKey: string;
  readonly region: string;
  readonly accountAlias: string;
  readonly status: Incident['status'];
  readonly proposalId: string | null;
  readonly authenticatedActionUrl: string;
  readonly approvalEndpointUrl?: string;
  readonly publishLatencyMs: number;
  readonly measuredReceiptDelayMs: number | null;
  readonly summary: string;
}

/**
 * FR-13 / EXT-06: Produces matching dashboard, email, and chat notifications
 * with authenticated action links (never exposing private Step Functions tokens).
 * Keeps API publish latency distinct from end-to-end operator receipt delay.
 */
export function buildAuthenticatedIncidentNotification(params: {
  readonly channel: 'dashboard' | 'email' | 'chat';
  readonly incident: Incident;
  readonly proposal: Proposal | null;
  readonly approvalApiUrl: string;
  readonly dashboardBaseUrl?: string;
  readonly publishLatencyMs?: number;
  readonly measuredReceiptDelayMs?: number | null;
  readonly measuredDeliveryDelayMs?: number;
}): IncidentNotificationPayload {
  const apiBase = params.approvalApiUrl.replace(/\/$/, '');
  const approvalEndpointUrl = params.proposal
    ? `${apiBase}/v1/approvals?incidentId=${encodeURIComponent(params.incident.incidentId)}&proposalId=${encodeURIComponent(params.proposal.proposalId)}`
    : `${apiBase}/v1/incidents/${encodeURIComponent(params.incident.incidentId)}`;
  // Prefer browser-navigable GET operator console URL when configured (POST-only /v1/approvals cannot approve via GET).
  const actionUrl = params.dashboardBaseUrl
    ? (() => {
        const dashBase = params.dashboardBaseUrl.replace(/\/$/, '');
        return params.proposal
          ? `${dashBase}/?incidentId=${encodeURIComponent(params.incident.incidentId)}&proposalId=${encodeURIComponent(params.proposal.proposalId)}`
          : `${dashBase}/?incidentId=${encodeURIComponent(params.incident.incidentId)}`;
      })()
    : approvalEndpointUrl;
  const deduplicationKey = `${params.incident.incidentId}:${params.incident.status}:${params.proposal?.proposalId ?? 'none'}:${params.channel}`;
  return {
    channel: params.channel,
    incidentId: params.incident.incidentId,
    deduplicationKey,
    region: params.incident.region,
    accountAlias: params.incident.accountAlias,
    status: params.incident.status,
    proposalId: params.proposal?.proposalId ?? null,
    authenticatedActionUrl: actionUrl,
    approvalEndpointUrl,
    publishLatencyMs: Math.max(0, params.publishLatencyMs ?? params.measuredDeliveryDelayMs ?? 0),
    measuredReceiptDelayMs:
      params.measuredReceiptDelayMs === undefined || params.measuredReceiptDelayMs === null
        ? null
        : Math.max(0, params.measuredReceiptDelayMs),
    summary: `[${params.incident.region}] ${params.incident.explanation}`,
  };
}

export interface SnsPublishClient {
  publish(input: {
    readonly topicArn: string;
    readonly subject: string;
    readonly message: string;
    readonly messageDeduplicationId?: string;
  }): Promise<{ readonly messageId: string }>;
}

/**
 * Publishes an authenticated incident notification to an SNS email topic and
 * records publish latency separately from operator receipt latency (which stays
 * null until an email/client receipt timestamp is observed).
 * Never embeds private Step Functions callback tokens.
 */
export async function publishIncidentNotificationViaSns(params: {
  readonly snsClient: SnsPublishClient;
  readonly topicArn: string;
  readonly incident: Incident;
  readonly proposal: Proposal | null;
  readonly approvalApiUrl: string;
  readonly dashboardBaseUrl?: string;
  readonly clockMs?: () => number;
  readonly observedReceiptAtMs?: number | null;
  readonly sentDeduplicationKeys?: Set<string>;
}): Promise<IncidentNotificationPayload & { readonly messageId: string; readonly deduplicated: boolean }> {
  const nowMs = params.clockMs ?? (() => Date.now());
  const startMs = nowMs();
  const basePayload = buildAuthenticatedIncidentNotification({
    channel: 'email',
    incident: params.incident,
    proposal: params.proposal,
    approvalApiUrl: params.approvalApiUrl,
    dashboardBaseUrl: params.dashboardBaseUrl,
    publishLatencyMs: 0,
    measuredReceiptDelayMs: null,
  });
  if (params.sentDeduplicationKeys?.has(basePayload.deduplicationKey)) {
    return {
      ...basePayload,
      publishLatencyMs: 0,
      measuredReceiptDelayMs: null,
      messageId: 'deduped',
      deduplicated: true,
    };
  }
  const res = await params.snsClient.publish({
    topicArn: params.topicArn,
    subject: `Credit Guard [${params.incident.region}] ${params.incident.status}: ${params.incident.resourceId}`,
    messageDeduplicationId: basePayload.deduplicationKey,
    message: JSON.stringify({
      incidentId: basePayload.incidentId,
      deduplicationKey: basePayload.deduplicationKey,
      region: basePayload.region,
      status: basePayload.status,
      proposalId: basePayload.proposalId,
      authenticatedActionUrl: basePayload.authenticatedActionUrl,
      summary: basePayload.summary,
      deliverySemantics: 'standard-sns-at-least-once',
    }),
  });
  params.sentDeduplicationKeys?.add(basePayload.deduplicationKey);
  const publishLatencyMs = Math.max(0, nowMs() - startMs);
  const measuredReceiptDelayMs =
    typeof params.observedReceiptAtMs === 'number'
      ? Math.max(0, params.observedReceiptAtMs - startMs)
      : null;
  return {
    ...basePayload,
    publishLatencyMs,
    measuredReceiptDelayMs,
    messageId: res.messageId,
    deduplicated: false,
  };
}
