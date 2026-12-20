import { useEffect, useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  Cpu,
  FileWarning,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  XCircle,
} from 'lucide-react';
import type { DashboardState, EvidenceItem } from '../types';
import {
  formatEvidenceSignalLabel,
  formatEvidenceValue,
  formatHumanUtc,
  formatIncidentTitle,
  formatMultiplier,
} from '../utils';

/** What is true now, separate from the proposal's own (historical) status. */
const CURRENT_OUTCOME_LABELS: Record<NonNullable<DashboardState['proposalStatus']>, string> = {
  pending: 'Awaiting a decision',
  'approval-delivery-pending': 'Approval recorded · delivering to the workflow',
  'approval-dispatched': 'Approved · execution being verified',
  'verified-applied': 'Paused · verified by read-back',
  'action-failed': 'Action failed · target unchanged',
  'action-held': 'Held for review · no further writes',
  declined: 'Declined or refused · nothing written',
  'undo-delivery-pending': 'Undo recorded · delivering',
  'undo-dispatched': 'Undo running · read-back pending',
  'undo-verified': 'Restored · prior setting verified',
  'undo-conflict': 'Undo stopped · owner change preserved',
};

interface IncidentWorkspaceProps {
  readonly state: DashboardState;
  readonly bearerToken: string;
  readonly onDecisionSubmitted: (result: { ok: boolean; message: string }) => void;
  readonly onOpenSignIn: () => void;
}

export function IncidentWorkspace({
  state,
  bearerToken,
  onDecisionSubmitted,
  onOpenSignIn,
}: IncidentWorkspaceProps) {
  const [selectedEvidenceId, setSelectedEvidenceId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState<string | null>(null);
  const [actionFeedback, setActionFeedback] = useState<{
    readonly ok: boolean;
    readonly text: string;
  } | null>(null);

  const incident = state.incident;
  const proposal = state.proposal;
  const proposalStatus = state.proposalStatus ?? 'pending';
  const investigation = state.investigation;
  const canDecide =
    state.session.signedIn &&
    state.session.mfaAssured &&
    proposal !== null &&
    Boolean(state.executionId) &&
    Boolean(bearerToken) &&
    proposalStatus === 'pending';
  const canUndo =
    state.session.signedIn &&
    state.session.mfaAssured &&
    Boolean(state.executionId) &&
    Boolean(bearerToken) &&
    proposalStatus === 'verified-applied' &&
    Boolean(state.undoRequest);

  async function sendDecision(action: 'approve' | 'decline' | 'undo') {
    if (!state.session.signedIn || !bearerToken) {
      onOpenSignIn();
      return;
    }
    if (action === 'undo') {
      if (!canUndo || !state.undoRequest) return;
    } else if (!canDecide || !proposal) {
      return;
    }

    setSubmitting(action);
    setActionFeedback(null);
    try {
      const executionId = state.executionId;
      if (!executionId) {
        setActionFeedback({ ok: false, text: 'No durable execution ARN is bound to this incident.' });
        return;
      }
      const body =
        action === 'undo'
          ? { action: 'undo', executionId, undoRequest: state.undoRequest }
          : { action, executionId, proposal };

      const res = await fetch('/v1/approvals', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${bearerToken}`,
        },
        body: JSON.stringify(body),
      });
      const data = (await res.json()) as {
        accepted?: boolean;
        outcome?: string;
        callbackDelivered?: boolean;
        error?: string;
      };
      if (!res.ok || data.error) {
        const msg = data.error ?? `Request failed (${res.status})`;
        setActionFeedback({ ok: false, text: msg });
        onDecisionSubmitted({ ok: false, message: msg });
      } else {
        const msg = `Decision '${action}' processed: ${data.outcome ?? (data.accepted ? 'accepted' : 'rejected')}${
          data.callbackDelivered ? ' · callback delivered' : ''
        }`;
        setActionFeedback({ ok: Boolean(data.accepted), text: msg });
        onDecisionSubmitted({ ok: Boolean(data.accepted), message: msg });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Network error submitting decision';
      setActionFeedback({ ok: false, text: msg });
    } finally {
      setSubmitting(null);
    }
  }

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (!e.altKey) return;
      const key = e.key.toLowerCase();
      if (key === 'a' && canDecide) {
        e.preventDefault();
        void sendDecision('approve');
      } else if (key === 'd' && canDecide) {
        e.preventDefault();
        void sendDecision('decline');
      } else if (key === 'u' && canUndo) {
        e.preventDefault();
        void sendDecision('undo');
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  });

  const headline = formatIncidentTitle(incident?.resourceId ?? null);
  const proposalExpired =
    proposal !== null && proposalStatus === 'pending' && Date.parse(proposal.expiresAtUtc) <= Date.now();
  const currentOutcome = proposal
    ? proposalExpired
      ? 'Expired without a decision · nothing written'
      : CURRENT_OUTCOME_LABELS[proposalStatus]
    : 'Monitoring · no action proposed';

  const currentConcurrencyLabel =
    proposal?.observedPreState.reservedConcurrentExecutions === null ||
    proposal?.observedPreState.reservedConcurrentExecutions === undefined
      ? 'Unreserved'
      : `Reserved (${proposal.observedPreState.reservedConcurrentExecutions})`;

  const proposedCap = proposal?.parameters.reservedConcurrentExecutions ?? 2;
  const citedIds = investigation?.citedEvidenceIds ?? proposal?.citedEvidenceIds ?? incident?.evidenceIds ?? [];
  const selectedEvidence: EvidenceItem | undefined = state.evidence.find(
    (ev) => ev.evidenceId === selectedEvidenceId,
  );

  return (
    <section
      aria-label="Active Incident Investigation and Evidence"
      className="grid grid-cols-1 gap-4 lg:grid-cols-3"
    >
      {/* Left (2/3): Active Incident & Action Card */}
      <article className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-5 shadow-[0_1px_2px_rgba(15,23,42,0.04)] lg:col-span-2">
        <div>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1 rounded-full border border-red-200 bg-red-50 px-2.5 py-0.5 text-xs font-semibold text-red-700">
                  Runaway burn · {formatMultiplier(incident?.baselineComparison.requestMultiplier ?? null)} baseline
                </span>
                {proposal && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 text-xs font-semibold text-amber-800">
                    Ask Mode · Dry-Run {proposal.dryRun ? 'Enabled' : 'Verified'}
                  </span>
                )}
                {proposalStatus === 'approval-delivery-pending' && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 text-xs font-semibold text-amber-800">
                    Approval Recorded · Callback Delivery Pending
                  </span>
                )}
                {proposalStatus === 'approval-dispatched' && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-sky-200 bg-sky-50 px-2.5 py-0.5 text-xs font-semibold text-sky-800">
                    Approval Dispatched · Execution Verification Pending
                  </span>
                )}
                {proposalStatus === 'verified-applied' && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-xs font-semibold text-emerald-700">
                    Cap Verified via Read-Back · Undo Ready
                  </span>
                )}
                {proposalStatus === 'action-failed' && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-red-200 bg-red-50 px-2.5 py-0.5 text-xs font-semibold text-red-700">
                    Action Failed · Target Unchanged
                  </span>
                )}
                {proposalStatus === 'action-held' && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-red-200 bg-red-50 px-2.5 py-0.5 text-xs font-semibold text-red-700">
                    Action Held · Review Required
                  </span>
                )}
                {proposalStatus === 'undo-delivery-pending' && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 text-xs font-semibold text-amber-800">
                    Undo Recorded · Callback Delivery Pending
                  </span>
                )}
                {proposalStatus === 'undo-dispatched' && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-sky-200 bg-sky-50 px-2.5 py-0.5 text-xs font-semibold text-sky-800">
                    Undo Dispatched · Read-Back Pending
                  </span>
                )}
                {proposalStatus === 'undo-verified' && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-xs font-semibold text-emerald-700">
                    Undo Verified · Prior Concurrency Restored
                  </span>
                )}
                {proposalStatus === 'undo-conflict' && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 text-xs font-semibold text-amber-800">
                    Undo Conflict · Owner Change Preserved
                  </span>
                )}
                {proposalStatus === 'declined' && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-slate-100 px-2.5 py-0.5 text-xs font-semibold text-slate-700">
                    Declined by Operator
                  </span>
                )}
              </div>
              <h1 className="mt-2 text-xl font-bold tracking-tight text-slate-900">{headline}</h1>
              <p className="mt-0.5 font-mono text-xs text-slate-500">
                {incident?.resourceId ?? '—'} · Observed {formatHumanUtc(incident?.lastObservedUtc)}
              </p>
              <p className="mt-1 text-xs text-slate-600" data-testid="current-outcome">
                <span className="font-semibold text-slate-800">Current outcome:</span> {currentOutcome}
                {proposal && (
                  <span className="text-slate-500"> · proposal expires {formatHumanUtc(proposal.expiresAtUtc)}</span>
                )}
              </p>
            </div>

            {proposal && (
              <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-right">
                <div className="text-[11px] font-medium text-slate-500">Proposal ID</div>
                <div className="font-mono text-xs font-semibold text-slate-800">
                  {proposal.proposalId}
                </div>
              </div>
            )}
          </div>

          {/* Structured Dry-Run Diff Panel */}
          <div className="mt-4 rounded-xl border border-slate-200 bg-slate-50/80 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-semibold tracking-wider text-slate-600 uppercase">
                Dry-Run Concurrency Diff
              </span>
              {proposal && (
                <span className="font-mono text-xs text-slate-500">
                  Config {proposal.observedPreState.configVersion} · Expires{' '}
                  {formatHumanUtc(proposal.expiresAtUtc)}
                </span>
              )}
            </div>

            {proposal ? (
              <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="rounded-lg border border-slate-200 bg-white p-3">
                  <div className="text-[11px] font-semibold text-slate-500 uppercase">At proposal time</div>
                  <div className="mt-1 font-mono text-sm font-bold text-slate-900">
                    {currentConcurrencyLabel}
                  </div>
                  <div className="mt-1 font-mono text-xs text-red-600">
                    ${proposal.expectedEffects.baselineHorizonCostUsd.displayUsd} /{' '}
                    {proposal.expectedEffects.horizonHours}h baseline
                  </div>
                </div>

                <div className="rounded-lg border border-amber-200 bg-amber-50/50 p-3">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-semibold text-amber-800 uppercase">
                      Proposed Action
                    </span>
                    <ArrowRight className="h-3.5 w-3.5 text-amber-700" />
                  </div>
                  <div className="mt-1 font-mono text-sm font-bold text-slate-900">
                    Pause (0) / Cap ({proposedCap})
                  </div>
                  <div className="mt-1 font-mono text-xs text-emerald-700">
                    ${proposal.expectedEffects.cappedHorizonResidualCostUsd.displayUsd} residual · Saves $
                    {proposal.expectedEffects.estimatedAvoidableCostUsd.displayUsd}
                  </div>
                </div>

                <div className="rounded-lg border border-slate-200 bg-white p-3">
                  <div className="text-[11px] font-semibold text-slate-500 uppercase">
                    Rollback Guarantee
                  </div>
                  <div className="mt-1 text-sm font-semibold text-slate-900">
                    Restores {currentConcurrencyLabel}
                  </div>
                  <div className="mt-1 text-xs text-slate-600">
                    Restores exact prior concurrency only after AWS read-back verification
                  </div>
                </div>
              </div>
            ) : (
              <p className="mt-2 text-sm text-slate-600">
                No active mutation proposal for this incident.
              </p>
            )}
          </div>

          {/* Investigator Summary + Evidence Citations */}
          <div className="mt-4 rounded-xl border border-slate-200 bg-white p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Cpu className="h-4 w-4 text-slate-600" />
                <span className="text-xs font-semibold tracking-wider text-slate-700 uppercase">
                  Investigator Summary
                </span>
              </div>

              {investigation?.source === 'strands' ? (
                <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700">
                  <Sparkles className="h-3 w-3" />
                  Strands Bedrock Grounded
                </span>
              ) : (
                <span
                  className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800"
                  title={investigation?.fallbackReason ?? 'Deterministic investigator fallback active'}
                >
                  <FileWarning className="h-3 w-3" />
                  Deterministic Fallback Active
                </span>
              )}
            </div>

            <p className="mt-2 text-sm leading-relaxed text-slate-700">
              {investigation?.summary ?? incident?.explanation ?? 'No investigation notes available.'}
            </p>

            {proposal?.waitingWorkImpact.recoveryWarning && (
              <p className="mt-2 rounded-lg border border-amber-200/80 bg-amber-50/70 px-3 py-2 text-xs text-amber-900">
                <strong>Waiting Work Note:</strong> {proposal.waitingWorkImpact.recoveryWarning}
              </p>
            )}

            {citedIds.length > 0 && (
              <div className="mt-3 flex flex-wrap items-center gap-1.5">
                <span className="mr-1 text-xs font-medium text-slate-500">Cited Evidence:</span>
                {citedIds.map((evId) => {
                  const active = selectedEvidenceId === evId;
                  return (
                    <button
                      key={evId}
                      type="button"
                      onClick={() => setSelectedEvidenceId(active ? null : evId)}
                      className={`rounded-md border px-2 py-0.5 font-mono text-xs font-medium transition ${
                        active
                          ? 'border-sky-600 bg-sky-50 text-sky-800 ring-1 ring-sky-500/30'
                          : 'border-slate-200 bg-slate-50 text-slate-700 hover:border-slate-300 hover:bg-slate-100'
                      }`}
                    >
                      {evId}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Action Buttons + Feedback */}
        <div className="mt-4 border-t border-slate-100 pt-4">
          {actionFeedback && (
            <div
              role="status"
              aria-live="polite"
              className={`mb-3 rounded-lg border px-3 py-2 text-xs font-medium ${
                actionFeedback.ok
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                  : 'border-red-200 bg-red-50 text-red-800'
              }`}
            >
              {actionFeedback.text}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Proposal response actions">
              <button
                id="btn-approve"
                type="button"
                disabled={!canDecide || submitting !== null}
                onClick={() => void sendDecision('approve')}
                className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white shadow-2xs transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-45"
              >
                <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
                {submitting === 'approve'
                  ? 'Submitting…'
                  : proposalStatus === 'verified-applied'
                    ? 'Cap Verified'
                    : proposalStatus === 'approval-dispatched'
                      ? 'Dispatched'
                      : proposalStatus === 'approval-delivery-pending'
                        ? 'Delivery Pending'
                        : 'Approve · Alt+A'}
              </button>

              <button
                id="btn-decline"
                type="button"
                disabled={!canDecide || submitting !== null}
                onClick={() => void sendDecision('decline')}
                className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-red-200 bg-white px-3.5 py-2 text-xs font-semibold text-red-700 shadow-2xs transition hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-45"
              >
                <XCircle className="h-3.5 w-3.5" />
                {submitting === 'decline'
                  ? 'Declining…'
                  : proposalStatus === 'declined'
                    ? 'Declined'
                    : 'Decline · Alt+D'}
              </button>

              <button
                id="btn-undo"
                type="button"
                disabled={!canUndo || submitting !== null}
                onClick={() => void sendDecision('undo')}
                className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-amber-300 bg-amber-50 px-3.5 py-2 text-xs font-semibold text-amber-900 shadow-2xs transition hover:bg-amber-100 disabled:cursor-not-allowed disabled:opacity-45"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                {submitting === 'undo'
                  ? 'Requesting…'
                  : proposalStatus === 'undo-verified'
                    ? 'Undo Verified'
                    : proposalStatus === 'undo-dispatched'
                      ? 'Undo Pending Verify'
                      : proposalStatus === 'undo-delivery-pending'
                        ? 'Undo Delivery Pending'
                        : 'Request Undo · Alt+U'}
              </button>
            </div>

            {!state.session.signedIn && (
              <button
                type="button"
                onClick={onOpenSignIn}
                className="inline-flex items-center gap-1 text-xs font-medium text-sky-700 hover:text-sky-800"
              >
                <ShieldAlert className="h-3.5 w-3.5" />
                Sign in with Cognito MFA to enable actions
              </button>
            )}
          </div>
        </div>
      </article>

      {/* Right (1/3): Evidence Coverage Table */}
      <article className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-5 shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
        <div>
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-bold text-slate-900">Evidence Coverage</h2>
            <span className="rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 font-mono text-[11px] font-semibold text-emerald-700">
              {state.evidence.length} signals
            </span>
          </div>
          <p className="mt-1 text-xs text-slate-500">
            Click any <code className="font-mono text-slate-700">ev_*</code> pill to inspect its source window.
          </p>

          <div className="mt-3 overflow-x-auto rounded-lg border border-slate-200">
            <table className="w-full border-collapse text-left text-xs">
              <thead className="bg-slate-50 text-[11px] font-semibold tracking-wide text-slate-500 uppercase">
                <tr>
                  <th className="border-b border-slate-200 px-3 py-2">Signal</th>
                  <th className="border-b border-slate-200 px-3 py-2">Observed Value</th>
                  <th className="border-b border-slate-200 px-3 py-2 text-right">Freshness</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 bg-white">
                {state.evidence.length === 0 ? (
                  <tr>
                    <td colSpan={3} className="px-3 py-4 text-center text-slate-500">
                      No scoped evidence collected yet.
                    </td>
                  </tr>
                ) : (
                  state.evidence.map((ev) => {
                    const isSelected = selectedEvidenceId === ev.evidenceId;
                    const freshStatus = ev.freshness.status;
                    const pillClass =
                      freshStatus === 'fresh'
                        ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                        : freshStatus === 'stale'
                          ? 'border-amber-200 bg-amber-50 text-amber-800'
                          : 'border-red-200 bg-red-50 text-red-700';

                    return (
                      <tr
                        key={ev.evidenceId}
                        onClick={() => setSelectedEvidenceId(isSelected ? null : ev.evidenceId)}
                        className={`cursor-pointer transition ${
                          isSelected ? 'bg-sky-50/80' : 'hover:bg-slate-50'
                        }`}
                      >
                        <td className="px-3 py-2.5 align-top">
                          <div className="font-semibold text-slate-900">
                            {formatEvidenceSignalLabel(ev.kind)}
                          </div>
                          <div className="font-mono text-[10px] text-slate-500">{ev.evidenceId}</div>
                        </td>
                        <td className="px-3 py-2.5 align-top font-mono text-xs text-slate-800">
                          {formatEvidenceValue(ev.measuredValue, ev.unit)}
                        </td>
                        <td className="px-3 py-2.5 text-right align-top">
                          <span
                            className={`inline-block rounded-full border px-2 py-0.5 text-[11px] font-semibold capitalize ${pillClass}`}
                          >
                            {freshStatus}
                          </span>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>

        {selectedEvidence && (
          <div className="mt-3 rounded-lg border border-sky-200 bg-sky-50/70 p-3 text-xs text-slate-800">
            <div className="flex items-center justify-between font-semibold text-sky-900">
              <span className="font-mono">{selectedEvidence.evidenceId}</span>
              <span>Observed {formatHumanUtc(selectedEvidence.freshness.observedAtUtc)}</span>
            </div>
            <p className="mt-1 text-slate-700">{selectedEvidence.summary}</p>
          </div>
        )}
      </article>
    </section>
  );
}
