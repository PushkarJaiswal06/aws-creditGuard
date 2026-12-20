import {
  SCHEMA_VERSION_V1,
  type Incident,
  type IncidentRevisionRecord,
  type UndoRequest,
  type VerifiedSessionClaims,
} from '@credit-guard/contracts';
import {
  computeExpectedUndoDigest,
  deriveConsecutiveVerifiedApprovals,
  type DynamoDbResponseStore,
} from '@credit-guard/response';
import type {
  AuditHistoryEntry,
  DashboardState,
  ProposalLifecycleStatus,
  ProtectedWorkloadSummary,
} from './dashboard-model.js';

export interface DiscoveredIncidentSummary {
  readonly incidentId: string;
  readonly revision: number;
  readonly resourceId: string;
  readonly status: string;
  readonly provenance: 'aws-live' | 'synthetic-fixture';
  readonly recordedAtUtc: string;
  readonly hasProposal: boolean;
  /** Where the incident stands now, from its durable approval record (not the revision status). */
  readonly bucket?: 'active' | 'acted' | 'declined' | 'expired' | 'info';
}

export interface DashboardIncidentDataProvider {
  loadAuthenticatedDashboardState(params: {
    readonly claims: VerifiedSessionClaims;
    readonly requestedIncidentId?: string | null;
    readonly baseState: DashboardState;
  }): Promise<DashboardState>;
  listIncidents?(params: {
    readonly claims: VerifiedSessionClaims;
  }): Promise<readonly DiscoveredIncidentSummary[]>;
}

export interface DurableDashboardStateProviderOptions {
  readonly store: DynamoDbResponseStore;
  readonly accountAlias: string;
  readonly region: string;
  readonly resourceId: string;
  readonly defaultIncidentId?: string;
  readonly serviceClock?: () => string;
}

function mapSnapshotToProposalStatus(params: {
  readonly currentState: string;
  readonly phase?: string | null;
  readonly verificationState?: string | null;
  readonly outcome?: string | null;
}): ProposalLifecycleStatus {
  if (
    params.currentState === 'Completed' &&
    params.phase === 'undo' &&
    params.verificationState === 'verified-applied'
  ) {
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

export interface ProtectedWindowSpan {
  readonly startUtc: string;
  readonly endUtc: string;
  readonly active: boolean;
  readonly label: string;
}

/**
 * Current and upcoming protected windows, overlapping ones merged (a repeated save
 * stores near-identical windows). Expired windows are dropped from the summary only;
 * the stored records are unchanged.
 */
export function summarizeProtectedWindows(
  windows: readonly { readonly startUtc: string; readonly endUtc: string }[],
  nowMs: number,
): ProtectedWindowSpan[] {
  const live = windows
    .map((w) => ({ start: Date.parse(w.startUtc), end: Date.parse(w.endUtc) }))
    .filter((w) => Number.isFinite(w.start) && Number.isFinite(w.end) && w.end > nowMs)
    .sort((a, b) => a.start - b.start);
  const merged: { start: number; end: number }[] = [];
  for (const w of live) {
    const last = merged[merged.length - 1];
    if (last && w.start <= last.end) last.end = Math.max(last.end, w.end);
    else merged.push({ ...w });
  }
  const fmt = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  return merged.map((w) => {
    const active = w.start <= nowMs;
    return {
      startUtc: new Date(w.start).toISOString(),
      endUtc: new Date(w.end).toISOString(),
      active,
      label: active ? `Protected now until ${fmt(w.end)}` : `Protected ${fmt(w.start)} – ${fmt(w.end)}`,
    };
  });
}

/**
 * Connects the authenticated operator dashboard directly to durable DynamoDB
 * incident revisions, investigation results, execution handoffs/snapshots,
 * trusted controls, funding snapshots, and hash-chained audit logs.
 */
export function createDurableDashboardStateProvider(
  options: DurableDashboardStateProviderOptions,
): DashboardIncidentDataProvider {
  const serviceClock = options.serviceClock ?? (() => new Date().toISOString());
  return {
    async listIncidents({ claims }) {
      if (claims.accountAlias !== options.accountAlias) {
        throw new Error('Dashboard account scope mismatch');
      }
      if (!options.store.listLatestIncidentRevisions) {
        return [];
      }
      const rows = await options.store.listLatestIncidentRevisions({
        accountAlias: options.accountAlias,
        region: options.region,
        resourceId: options.resourceId,
        limit: 25,
      });
      const nowMs = Date.parse(serviceClock());
      return Promise.all(
        rows.map(async (r) => {
          let bucket: DiscoveredIncidentSummary['bucket'] = 'info';
          if (r.proposal) {
            const approval = await options.store.getApproval(r.proposal.proposalId).catch(() => null);
            bucket =
              approval?.status === 'APPROVED_CONSUMED'
                ? 'acted'
                : approval?.status === 'DECLINED'
                  ? 'declined'
                  : approval?.status === 'EXPIRED' || Date.parse(r.proposal.expiresAtUtc) <= nowMs
                    ? 'expired'
                    : 'active';
          }
          return {
            incidentId: r.incidentId,
            revision: r.revision,
            resourceId: r.resourceId,
            status: r.status,
            provenance: r.provenance,
            recordedAtUtc: r.recordedAtUtc,
            hasProposal: r.proposal !== null,
            bucket,
          };
        }),
      );
    },
    async loadAuthenticatedDashboardState({ claims, requestedIncidentId, baseState }) {
      if (claims.accountAlias !== options.accountAlias) {
        throw new Error('Dashboard account scope mismatch');
      }
      let incidentId = requestedIncidentId?.trim() || options.defaultIncidentId || '';
      if (!incidentId && options.store.listLatestIncidentRevisions) {
        const latestRows = await options.store.listLatestIncidentRevisions({
          accountAlias: options.accountAlias,
          region: options.region,
          resourceId: options.resourceId,
          limit: 1,
        });
        incidentId = latestRows[0]?.incidentId ?? '';
      }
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

      // Shield and drawer both come from the trusted intent: a permanently protected
      // workload, or an opted-in one inside a current or upcoming protected window.
      const windowSpans = intent
        ? summarizeProtectedWindows(intent.protectedWindows, Date.parse(serviceClock()))
        : [];
      const protectedNow =
        intent !== null && intent !== undefined &&
        (intent.protectionStatus === 'protected' || windowSpans.some((w) => w.active));
      const protectedWorkloads: ProtectedWorkloadSummary[] =
        intent && (intent.protectionStatus === 'protected' || windowSpans.length > 0)
          ? [
              {
                resourceId: intent.resourceId,
                displayName: intent.resourceId.replace(/^lambda:/, ''),
                windowLabel:
                  windowSpans.length > 0
                    ? windowSpans.map((w) => w.label).join('; ')
                    : 'Always protected',
                protectionStatus:
                  protectedNow || intent.protectionStatus === 'guard-infrastructure'
                    ? 'protected'
                    : intent.protectionStatus,
                policyDecision: protectedNow
                  ? 'Cedar refuses every action while protected'
                  : 'Protected window scheduled',
                lastOutcome: 'unverified',
                unchangedStateConfirmed: false,
              },
            ]
          : [];

      // Older revisions lack the original financial snapshot. Keep it unavailable
      // until a new observation supplies measured inputs.
      const mappedIncident: Incident | null = revision?.incident ?? null;

      let proposalStatus: ProposalLifecycleStatus = executionSnapshot
        ? mapSnapshotToProposalStatus({
            currentState: executionSnapshot.currentState,
            phase: executionSnapshot.lastActionResult?.phase ?? null,
            verificationState: executionSnapshot.lastActionResult?.verificationState ?? null,
            outcome: executionSnapshot.lastActionResult?.outcome ?? null,
          })
        : 'pending';

      // Build an action-specific validated UndoRequest strictly from durable verified execution records
      // and current operator authorization; never fabricate placeholder undo requests.
      const resolvedExecutionArn = handoff?.executionArn ?? executionSnapshot?.executionId ?? null;
      let executeOperationKey: string | null = executionSnapshot?.executeOperationKey ?? null;

      // On AWS the Step Functions workers do not advance the execution snapshot past the
      // approval wait, so derive the lifecycle from the durable records the executor does
      // write: the consumed approval points at its operation, whose status is read-back
      // verified; the consumed undo approval points at the undo operation.
      const proposalId = revision?.proposal?.proposalId ?? null;
      if (
        resolvedExecutionArn &&
        proposalId &&
        (proposalStatus === 'pending' || proposalStatus === 'approval-dispatched')
      ) {
        const approval = await options.store.getApproval(proposalId);
        const execOp =
          approval?.status === 'APPROVED_CONSUMED' && approval.consumedOperationKey
            ? await options.store.getOperation(approval.consumedOperationKey)
            : null;
        if (execOp && execOp.phase === 'execute' && execOp.executionId === resolvedExecutionArn) {
          executeOperationKey = execOp.operationKey;
          if (execOp.status === 'VERIFIED_APPLIED') proposalStatus = 'verified-applied';
          else if (execOp.status === 'DENIED' || execOp.status === 'VERIFIED_NOT_APPLIED') proposalStatus = 'action-failed';
          else if (execOp.status === 'AMBIGUOUS_HELD') proposalStatus = 'action-held';
          else proposalStatus = 'approval-dispatched';
          const undoApproval = await options.store.getUndoApproval(`undo-${proposalId}`);
          if (undoApproval?.status === 'APPROVED_CONSUMED' && undoApproval.executionId === resolvedExecutionArn) {
            const undoOp = undoApproval.consumedUndoOperationKey
              ? await options.store.getOperation(undoApproval.consumedUndoOperationKey)
              : null;
            proposalStatus = undoOp?.status === 'VERIFIED_APPLIED' ? 'undo-verified' : 'undo-dispatched';
          }
        }
      }

      let derivedUndoRequest: UndoRequest | null = null;
      if (
        proposalStatus === 'verified-applied' &&
        resolvedExecutionArn &&
        executeOperationKey &&
        controls &&
        !controls.globalPause
      ) {
        const origOp = await options.store.getOperation(executeOperationKey);
        const targetLock = origOp ? await options.store.getTargetLock(origOp.targetKey) : null;
        const trustedActor = await options.store.getTrustedActorIdentity(claims.subjectId);
        const nowUtc = serviceClock();
        const nowMs = Date.parse(nowUtc);
        const hasUndoRole = trustedActor?.roles.some(
          (r) =>
            r === 'credit-guard:undo-operator' ||
            r === 'credit-guard:approver' ||
            r === 'credit-guard:operator',
        );
        if (
          origOp &&
          origOp.phase === 'execute' &&
          origOp.status === 'VERIFIED_APPLIED' &&
          origOp.afterConfig !== null &&
          origOp.executionId === resolvedExecutionArn &&
          origOp.accountAlias === claims.accountAlias &&
          targetLock?.heldDueToUncertainty !== true &&
          trustedActor &&
          trustedActor.mfaVerified &&
          hasUndoRole &&
          nowMs >= Date.parse(trustedActor.authenticatedAtUtc) &&
          nowMs < Date.parse(trustedActor.sessionExpiresAtUtc)
        ) {
          const expiresAtMs = Math.min(
            Date.parse(trustedActor.sessionExpiresAtUtc),
            nowMs + 60 * 60 * 1000,
          );
          const expiresAtUtc = new Date(expiresAtMs).toISOString();
          const undoBase: Omit<UndoRequest, 'undoDigest'> = {
            schemaVersion: SCHEMA_VERSION_V1,
            undoProposalId: `undo-${origOp.proposalId}`,
            executionId: resolvedExecutionArn,
            originalOperationKey: origOp.operationKey,
            originalProposalId: origOp.proposalId,
            originalProposalDigest: origOp.proposalDigest,
            accountAlias: origOp.accountAlias,
            region: origOp.region,
            resourceId: origOp.resourceId,
            service: 'aws-lambda',
            action: 'undo-lambda-concurrency-cap',
            dryRun: origOp.proposalDryRun,
            expectedCurrentConfig: {
              reservedConcurrentExecutions: origOp.afterConfig.reservedConcurrentExecutions,
              configVersion: origOp.afterConfig.configVersion,
            },
            restoreTargetConfig: {
              reservedConcurrentExecutions: origOp.beforeConfig.reservedConcurrentExecutions,
              configVersion: origOp.beforeConfig.configVersion,
            },
            policyVersion: controls.policyVersion,
            expiresAtUtc,
            actor: trustedActor,
            decidedAtUtc: nowUtc,
            reason: 'Explicit operator restoration of verified prior Lambda concurrency',
          };
          derivedUndoRequest = {
            ...undoBase,
            undoDigest: computeExpectedUndoDigest({
              ...undoBase,
              undoDigest: '0'.repeat(64),
            }),
          };
        }
      }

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
        protectedWindowSummary:
          intent?.protectionStatus === 'protected'
            ? 'Always protected'
            : windowSpans.length > 0
              ? windowSpans.map((w) => w.label).join('; ')
              : baseState.onboarding.protectedWindowSummary,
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
        undoRequest: derivedUndoRequest,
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
