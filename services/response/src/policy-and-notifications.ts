import {
  ContractValidationError,
  parseWithBoundary,
  StandingPolicySchema,
  UtcTimestampSchema,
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
 * FR-20: Offers a narrow, revocable, expiring standing policy only after >=3 clean
 * approvals on the same scoped workload.
 */
export function offerStandingPolicyAfterThreeApprovals(params: {
  readonly cleanApprovalCount: number;
  readonly standingPolicyId: string;
  readonly policyVersion: string;
  readonly accountAlias: string;
  readonly region: string;
  readonly resourceId: string;
  readonly minConcurrencyCap: number;
  readonly maxConcurrencyCap: number;
  readonly expiresAtUtc: string;
}): StandingPolicyOffer {
  if (params.cleanApprovalCount < 3) {
    return {
      eligible: false,
      cleanApprovalCount: params.cleanApprovalCount,
      reason: `Standing policy requires >=3 clean approvals (observed ${params.cleanApprovalCount}).`,
      suggestedPolicy: null,
    };
  }
  return {
    eligible: true,
    cleanApprovalCount: params.cleanApprovalCount,
    reason: 'Eligible for bounded, revocable standing policy after 3 clean approvals.',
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
  readonly region: string;
  readonly accountAlias: string;
  readonly status: Incident['status'];
  readonly proposalId: string | null;
  readonly authenticatedActionUrl: string;
  readonly measuredDeliveryDelayMs: number;
  readonly summary: string;
}

/**
 * FR-13 / EXT-06: Produces matching dashboard, email, and chat notifications
 * with authenticated action links (never exposing private Step Functions tokens).
 */
export function buildAuthenticatedIncidentNotification(params: {
  readonly channel: 'dashboard' | 'email' | 'chat';
  readonly incident: Incident;
  readonly proposal: Proposal | null;
  readonly approvalApiUrl: string;
  readonly measuredDeliveryDelayMs: number;
}): IncidentNotificationPayload {
  const base = params.approvalApiUrl.replace(/\/$/, '');
  const actionUrl = params.proposal
    ? `${base}/v1/approvals?incidentId=${encodeURIComponent(params.incident.incidentId)}&proposalId=${encodeURIComponent(params.proposal.proposalId)}`
    : `${base}/v1/incidents/${encodeURIComponent(params.incident.incidentId)}`;
  return {
    channel: params.channel,
    incidentId: params.incident.incidentId,
    region: params.incident.region,
    accountAlias: params.incident.accountAlias,
    status: params.incident.status,
    proposalId: params.proposal?.proposalId ?? null,
    authenticatedActionUrl: actionUrl,
    measuredDeliveryDelayMs: Math.max(0, params.measuredDeliveryDelayMs),
    summary: `[${params.incident.region}] ${params.incident.explanation}`,
  };
}

export interface SnsPublishClient {
  publish(input: {
    readonly topicArn: string;
    readonly subject: string;
    readonly message: string;
  }): Promise<{ readonly messageId: string }>;
}

/**
 * Publishes an authenticated incident notification to an SNS email topic and
 * measures actual delivery latency without exposing private callback tokens.
 */
export async function publishIncidentNotificationViaSns(params: {
  readonly snsClient: SnsPublishClient;
  readonly topicArn: string;
  readonly incident: Incident;
  readonly proposal: Proposal | null;
  readonly approvalApiUrl: string;
  readonly clockMs?: () => number;
}): Promise<IncidentNotificationPayload & { readonly messageId: string }> {
  const nowMs = params.clockMs ?? (() => Date.now());
  const startMs = nowMs();
  const basePayload = buildAuthenticatedIncidentNotification({
    channel: 'email',
    incident: params.incident,
    proposal: params.proposal,
    approvalApiUrl: params.approvalApiUrl,
    measuredDeliveryDelayMs: 0,
  });
  const res = await params.snsClient.publish({
    topicArn: params.topicArn,
    subject: `Credit Guard [${params.incident.region}] ${params.incident.status}: ${params.incident.resourceId}`,
    message: JSON.stringify({
      incidentId: basePayload.incidentId,
      region: basePayload.region,
      status: basePayload.status,
      proposalId: basePayload.proposalId,
      authenticatedActionUrl: basePayload.authenticatedActionUrl,
      summary: basePayload.summary,
    }),
  });
  const delayMs = Math.max(0, nowMs() - startMs);
  return {
    ...basePayload,
    measuredDeliveryDelayMs: delayMs,
    messageId: res.messageId,
  };
}
