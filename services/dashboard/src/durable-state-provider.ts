import type {
  Incident,
  IncidentRevisionRecord,
  VerifiedSessionClaims,
} from '@credit-guard/contracts';
import {
  deriveConsecutiveVerifiedApprovals,
  type DynamoDbResponseStore,
} from '@credit-guard/response';
import type {
  AuditHistoryEntry,
  DashboardState,
  ProposalLifecycleStatus,
  ProtectedWorkloadSummary,
} from './dashboard-model.js';

export interface DashboardIncidentDataProvider {
  loadAuthenticatedDashboardState(params: {
    readonly claims: VerifiedSessionClaims;
    readonly requestedIncidentId?: string | null;
    readonly baseState: DashboardState;
  }): Promise<DashboardState>;
}

export interface DurableDashboardStateProviderOptions {
  readonly store: DynamoDbResponseStore;
  readonly accountAlias: string;
  readonly region: string;
  readonly resourceId: string;
  readonly defaultIncidentId?: string;
}

function mapSnapshotToProposalStatus(params: {
  readonly currentState: string;
  readonly verificationState?: string | null;
  readonly outcome?: string | null;
}): ProposalLifecycleStatus {
  if (params.currentState === 'Completed' && params.verificationState === 'verified-applied') {
    return 'undo-verified';
  }
  if (params.outcome === 'denied-owner-conflict') {
    return 'undo-conflict';
  }
  if (params.currentState === 'DeniedOrExpired') {
    return 'declined';
  }
  if (
    params.currentState === 'HeldForHumanReview' ||
    params.verificationState === 'attempted-unverified' ||
    params.verificationState === 'unknown'
  ) {
    return 'action-held';
  }
  if (
    params.currentState === 'VerifyPostActionAndBacklog' ||
    params.currentState === 'AwaitingExplicitUndo' ||
    params.currentState === 'WaitForSettledMetrics'
  ) {
    return params.verificationState === 'verified-applied' ? 'verified-applied' : 'approval-dispatched';
  }
  if (
    params.currentState === 'ExecuteUndoAction' ||
    params.currentState === 'RecoverAmbiguousUndo' ||
    params.currentState === 'VerifyUndoReadBack' ||
    params.currentState === 'VerifyPostUndoWork'
  ) {
    return 'undo-dispatched';
  }
  if (
    params.currentState === 'ConsumeApprovalAndLock' ||
    params.currentState === 'ExecuteCatalogAction'
  ) {
    return 'approval-dispatched';
  }
  return 'pending';
}

/**
 * Connects the authenticated operator dashboard directly to durable DynamoDB
 * incident revisions, investigation results, execution handoffs/snapshots,
 * trusted controls, funding snapshots, and hash-chained audit logs.
 */
export function createDurableDashboardStateProvider(
  options: DurableDashboardStateProviderOptions,
): DashboardIncidentDataProvider {
  return {
    async loadAuthenticatedDashboardState({ claims, requestedIncidentId, baseState }) {
      if (claims.accountAlias !== options.accountAlias) {
        throw new Error('Dashboard account scope mismatch');
      }
      const incidentId = requestedIncidentId?.trim() || options.defaultIncidentId || '';
      const [controls, intent, funding, auditEntries] = await Promise.all([
        options.store.getTrustedControlState(
          options.accountAlias,
          options.region,
          options.resourceId,
        ),
        options.store.getTrustedWorkloadIntent(
          options.accountAlias,
          options.region,
          options.resourceId,
        ),
        options.store.getTrustedFundingSnapshot(options.accountAlias),
        options.store.listAuditEntries({
          accountAlias: options.accountAlias,
          region: options.region,
          resourceId: options.resourceId,
        }),
      ]);

      const revision: IncidentRevisionRecord | null = incidentId
        ? await options.store.getLatestIncidentRevision(incidentId)
        : null;

      // Enforce account scope isolation before returning incident records
      if (revision && (
        revision.accountAlias !== options.accountAlias || revision.region !== options.region ||
        revision.resourceId !== options.resourceId
      )) {
        throw new Error('Dashboard incident scope mismatch');
      }

      const investigation = revision
        ? await options.store.getInvestigationResult(revision.incidentId, revision.revision)
        : null;
      const handoff =
        revision && options.store.getExecutionHandoff
          ? await options.store.getExecutionHandoff(revision.incidentId, revision.revision)
          : null;
      const executionSnapshot = handoff
        ? await options.store.getExecutionSnapshot(handoff.executionArn)
        : null;

      const auditHistory: AuditHistoryEntry[] = auditEntries.map((entry) => ({
        sequence: entry.sequence,
        phase: entry.phase,
        outcome: entry.outcome,
        reason: entry.reason,
        recordedAtUtc: entry.recordedAtUtc,
        actorOrPolicyRef: entry.actorOrPolicyRef,
        proposalDigest: entry.proposalDigest,
        previousDigest: entry.previousDigest,
        entryDigest: entry.entryDigest,
      }));

      const cleanApprovals = deriveConsecutiveVerifiedApprovals({
        auditEntries,
        accountAlias: options.accountAlias,
        region: options.region,
        resourceId: options.resourceId,
      });

      const protectedWorkloads: ProtectedWorkloadSummary[] =
        intent && intent.protectionStatus === 'protected'
          ? [
              {
                resourceId: intent.resourceId,
                displayName: intent.resourceId,
                windowLabel:
                  intent.protectedWindows.length > 0
                    ? `${intent.protectedWindows[0]!.startUtc}–${intent.protectedWindows[0]!.endUtc}`
                    : 'Always protected',
                protectionStatus: 'protected',
                policyDecision: 'Protected by workload intent',
                lastOutcome: 'unverified',
                unchangedStateConfirmed: false,
              },
            ]
          : [];

      // Older revisions lack the original financial snapshot. Keep it unavailable
      // until a new observation supplies measured inputs.
      const mappedIncident: Incident | null = revision?.incident ?? null;

      const proposalStatus: ProposalLifecycleStatus = executionSnapshot
        ? mapSnapshotToProposalStatus({
            currentState: executionSnapshot.currentState,
            verificationState: executionSnapshot.lastActionResult?.verificationState ?? null,
            outcome: executionSnapshot.lastActionResult?.outcome ?? null,
          })
        : 'pending';

      const onboarding = {
        ...baseState.onboarding,
        accountMode: funding?.accountMode ?? baseState.onboarding.accountMode,
        creditRemainingUsd:
          funding?.accountMode === 'free'
            ? Number(funding.availableCreditsUsd)
            : baseState.onboarding.creditRemainingUsd,
        creditExpiresAtUtc:
          funding?.accountMode === 'free'
            ? funding.planExpiresAtUtc
            : baseState.onboarding.creditExpiresAtUtc,
        monthlyBudgetUsd:
          funding?.accountMode === 'paid' && funding.budgetLimitUsd !== null
            ? Number(funding.budgetLimitUsd)
            : baseState.onboarding.monthlyBudgetUsd,
        protectionStatus:
          controls?.protectionStatus === 'protected' ||
          controls?.protectionStatus === 'opted-in' ||
          controls?.protectionStatus === 'unmanaged'
            ? controls.protectionStatus
            : baseState.onboarding.protectionStatus,
        mutationsEnabled: false,
      };

      return {
        ...baseState,
        provenance: revision?.provenance ?? 'aws-live',
        executionId: handoff?.executionArn ?? executionSnapshot?.executionId,
        onboarding,
        incident: mappedIncident,
        forecast: revision?.fundingForecast ?? null,
        freeForecast: null,
        paidForecast: null,
        investigation: investigation
          ? {
              source: investigation.source,
              fallbackReason: investigation.fallbackReason,
              summary: investigation.explanation,
              citedEvidenceIds: investigation.evidenceIds,
            }
          : null,
        protectedWorkloads,
        revisions: revision ? [revision] : [],
        auditHistory,
        earnedAutonomy: {
          cleanApprovals,
          requiredApprovals: 3,
          standingPolicyEligible: cleanApprovals >= 3,
        },
        evidence: revision?.evidence ?? [],
        proposal: revision?.proposal ?? null,
        proposalStatus,
        undoRequest: null,
        notifications:
          handoff && handoff.notificationStatus
            ? [
                {
                  id: `handoff-${handoff.executionId}`,
                  severity: handoff.notificationStatus === 'SENT' ? 'info' : 'warning',
                  message: `Workflow ${handoff.executionId} handoff recorded (notification status: ${handoff.notificationStatus}).`,
                  recordedAtUtc: handoff.notificationUpdatedAtUtc ?? handoff.startedAtUtc,
                },
              ]
            : [],
      };
    },
  };
}
