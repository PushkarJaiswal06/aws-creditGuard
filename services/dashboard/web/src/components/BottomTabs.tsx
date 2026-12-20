import { useEffect, useState } from 'react';
import { Bell, Clock, FileCode2, Link2, Receipt, ShieldCheck } from 'lucide-react';
import type { DashboardState } from '../types';
import { formatHumanUtc, maskActorId, truncateDigest } from '../utils';

interface BottomTabsProps {
  readonly state: DashboardState;
  readonly bearerToken?: string;
}

type TabId = 'policies' | 'timeline' | 'audit' | 'notifications' | 'guard-cost';

interface GuardCostLine {
  readonly service: string;
  readonly meter: string;
  readonly quantity: number | null;
  readonly unit: string;
  readonly costUsd: number | null;
  readonly provenance: 'measured' | 'counted' | 'modeled' | 'unknown';
  readonly note?: string;
}

interface GuardCostReport {
  readonly windowStartUtc: string;
  readonly windowEndUtc: string;
  readonly windowHours: number;
  readonly priceVersion: string;
  readonly lines: readonly GuardCostLine[];
  readonly knownTotalUsd: number;
  readonly projectedMonthlyUsd: number;
  readonly targetMonthlyUsd: number;
  readonly withinTarget: boolean | null;
  readonly coverage: 'complete' | 'partial';
  readonly rateNote: string;
}

export function BottomTabs({ state, bearerToken }: BottomTabsProps) {
  const [activeTab, setActiveTab] = useState<TabId>('policies');
  const [guardCost, setGuardCost] = useState<GuardCostReport | null>(null);
  const [guardCostStatus, setGuardCostStatus] = useState<string>('Not loaded');

  useEffect(() => {
    if (activeTab !== 'guard-cost' || !bearerToken) return;
    let cancelled = false;
    setGuardCostStatus('Measuring Guard usage from CloudWatch...');
    fetch('/api/guard-cost', { headers: { authorization: `Bearer ${bearerToken}` } })
      .then(async (res) => {
        const body = (await res.json()) as { report?: GuardCostReport | null; reason?: string };
        if (cancelled) return;
        setGuardCost(body.report ?? null);
        setGuardCostStatus(body.report ? '' : `Unavailable (${body.reason ?? `HTTP ${res.status}`})`);
      })
      .catch(() => {
        if (!cancelled) setGuardCostStatus('Unavailable (request failed)');
      });
    return () => {
      cancelled = true;
    };
  }, [activeTab, bearerToken]);

  const revisions = state.revisions ?? [];
  const auditHistory = state.auditHistory ?? [];
  const policies = state.policies ?? [];
  const notifications = state.notifications ?? [];
  const earned = state.earnedAutonomy ?? {
    cleanApprovals: 0,
    requiredApprovals: 3,
    standingPolicyEligible: false,
  };
  const autonomyPct = Math.min(
    100,
    Math.round((earned.cleanApprovals / Math.max(1, earned.requiredApprovals)) * 100),
  );

  const tabs: { readonly id: TabId; readonly label: string; readonly count: number | string; readonly icon: typeof ShieldCheck }[] = [
    { id: 'policies', label: 'Cedar & Standing Policies', count: policies.length, icon: FileCode2 },
    { id: 'timeline', label: 'Incident Timeline', count: revisions.length, icon: Clock },
    { id: 'audit', label: 'Hash-Chained Audit Log', count: auditHistory.length, icon: Link2 },
    { id: 'notifications', label: 'Notifications', count: notifications.length, icon: Bell },
    {
      id: 'guard-cost',
      label: 'Guard Running Cost',
      // The measured 24 h cost once loaded; never a bare 0 that reads as "free".
      count: guardCost ? '$' + guardCost.knownTotalUsd.toFixed(4) : 'open to measure',
      icon: Receipt,
    },
  ];

  return (
    <section
      aria-label="Policies, Incident Timeline, and Audit History"
      className="rounded-xl border border-slate-200 bg-white shadow-[0_1px_2px_rgba(15,23,42,0.04)]"
    >
      <div
        role="tablist"
        aria-label="Operational records"
        className="flex flex-wrap gap-1 border-b border-slate-200 px-4 pt-3 sm:px-5"
      >
        {tabs.map((tab) => {
          const Icon = tab.icon;
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={isActive}
              onClick={() => setActiveTab(tab.id)}
              className={`inline-flex items-center gap-1.5 border-b-2 px-3 py-2.5 text-xs font-semibold transition ${
                isActive
                  ? 'border-slate-900 text-slate-900'
                  : 'border-transparent text-slate-500 hover:border-slate-300 hover:text-slate-700'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              <span>{tab.label}</span>
              <span
                className={`rounded-full px-1.5 py-0.5 font-mono text-[10px] ${
                  isActive ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600'
                }`}
              >
                {tab.count}
              </span>
            </button>
          );
        })}
      </div>

      <div className="p-4 sm:p-5">
        {activeTab === 'policies' && (
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
            <div className="space-y-3 lg:col-span-1">
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5">
                <div className="flex items-center justify-between text-xs font-semibold text-slate-800">
                  <span>Earned Autonomy Progress</span>
                  <span className="font-mono text-slate-900">
                    {earned.cleanApprovals}/{earned.requiredApprovals} clean approvals
                  </span>
                </div>
                <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-slate-200">
                  <div
                    className="h-full rounded-full bg-emerald-600 transition-all"
                    style={{ width: `${autonomyPct}%` }}
                  />
                </div>
                <p className="mt-2 text-xs text-slate-600">
                  {earned.standingPolicyEligible
                    ? 'Eligible for a narrow, revocable standing policy.'
                    : 'Standing automation unlocks only after 3 clean, verified operator approvals.'}
                </p>
              </div>

              <div className="space-y-2">
                {policies.length === 0 ? (
                  <p className="text-xs text-slate-500">Default Cedar Ask/Dry-Run policy active.</p>
                ) : (
                  policies.map((p) => (
                    <div
                      key={p.policyId}
                      className="rounded-lg border border-slate-200 bg-white p-3 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-slate-900">{p.policyId}</span>
                        <span className="rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 uppercase">
                          {p.status}
                        </span>
                      </div>
                      <div className="mt-0.5 font-mono text-[11px] text-slate-500">
                        {p.policyVersion}
                      </div>
                      <p className="mt-1.5 text-slate-600">{p.summary}</p>
                    </div>
                  ))
                )}
              </div>
            </div>

            <div className="min-w-0 lg:col-span-2">
              <div className="flex items-center justify-between pb-2">
                <span className="text-xs font-semibold text-slate-700">
                  Active Cedar Policy (`@cedar-policy/cedar-wasm` · strict schema v1)
                </span>
                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-700">
                  <ShieldCheck className="h-3.5 w-3.5" />
                  Fail-Closed Enforced
                </span>
              </div>
              <pre className="max-h-72 overflow-x-auto whitespace-pre-wrap break-words rounded-lg border border-slate-200 bg-slate-50 p-3.5 font-mono text-xs leading-relaxed text-slate-800">
                <code>
                  {state.cedarPolicyText ??
                    `@id("forbid-dry-run")\nforbid (principal, action, resource is CreditGuard::LambdaTarget)\nwhen { context.dryRun == true };`}
                </code>
              </pre>
            </div>
          </div>
        )}

        {activeTab === 'timeline' && (
          <div className="space-y-3">
            {revisions.length === 0 ? (
              <p className="text-xs text-slate-500">No durable incident revisions recorded yet.</p>
            ) : (
              revisions.map((rev) => (
                <div
                  key={`${rev.incidentId}-${rev.revision}`}
                  className="flex flex-col justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50/60 p-3.5 sm:flex-row sm:items-center"
                >
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="rounded bg-slate-900 px-2 py-0.5 font-mono text-[11px] font-semibold text-white">
                        Rev {rev.revision}
                      </span>
                      <span className="font-mono text-xs font-semibold text-slate-800">
                        {rev.resourceId}
                      </span>
                      <span className="rounded-full border border-slate-200 bg-white px-2 py-0.5 font-mono text-[11px] font-medium text-slate-700">
                        {rev.status}
                      </span>
                    </div>
                    {rev.outstandingQuestion && (
                      <p className="mt-1.5 text-xs text-slate-700">{rev.outstandingQuestion}</p>
                    )}
                  </div>
                  <div className="shrink-0 text-right font-mono text-xs text-slate-500">
                    {formatHumanUtc(rev.recordedAtUtc)}
                  </div>
                </div>
              ))
            )}
          </div>
        )}

        {activeTab === 'audit' && (
          <div className="overflow-x-auto rounded-lg border border-slate-200">
            <table className="w-full border-collapse text-left text-xs">
              <thead className="bg-slate-50 text-[11px] font-semibold tracking-wide text-slate-500 uppercase">
                <tr>
                  <th className="border-b border-slate-200 px-3 py-2">#</th>
                  <th className="border-b border-slate-200 px-3 py-2">Phase &amp; Outcome</th>
                  <th className="border-b border-slate-200 px-3 py-2">Actor / Policy</th>
                  <th className="border-b border-slate-200 px-3 py-2">Reason</th>
                  <th className="border-b border-slate-200 px-3 py-2">Hash Chain</th>
                  <th className="border-b border-slate-200 px-3 py-2 text-right">Time</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 bg-white">
                {auditHistory.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-3 py-4 text-center text-slate-500">
                      No audit entries recorded yet.
                    </td>
                  </tr>
                ) : (
                  auditHistory.map((entry) => (
                    <tr key={entry.sequence} className="hover:bg-slate-50">
                      <td className="px-3 py-2.5 font-mono font-semibold text-slate-900">
                        #{entry.sequence}
                      </td>
                      <td className="px-3 py-2.5">
                        <div className="font-medium text-slate-900">{entry.phase}</div>
                        <span className="mt-0.5 inline-block rounded border border-slate-200 bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-700">
                          {entry.outcome}
                        </span>
                      </td>
                      <td className="px-3 py-2.5 font-mono text-[11px] text-slate-700">
                        {entry.actorOrPolicyRef ? maskActorId(entry.actorOrPolicyRef) : 'system'}
                      </td>
                      <td className="max-w-xs px-3 py-2.5 text-slate-600">{entry.reason}</td>
                      <td className="px-3 py-2.5 font-mono text-[11px] text-slate-500">
                        <div>prev: {truncateDigest(entry.previousDigest)}</div>
                        <div className="text-slate-800">curr: {truncateDigest(entry.entryDigest)}</div>
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono text-[11px] text-slate-500">
                        {formatHumanUtc(entry.recordedAtUtc)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}

        {activeTab === 'guard-cost' && (
          <div className="space-y-3" aria-live="polite">
            {!guardCost ? (
              <p className="text-xs text-slate-500">{guardCostStatus}</p>
            ) : (
              <>
                <div className="flex flex-wrap items-baseline gap-x-6 gap-y-1 text-xs text-slate-600">
                  <span>
                    <span className="font-mono text-lg font-bold text-slate-900">
                      ${guardCost.knownTotalUsd.toFixed(4)}
                    </span>{' '}
                    measured over the last {guardCost.windowHours.toFixed(0)} h
                  </span>
                  <span>
                    ~${guardCost.projectedMonthlyUsd.toFixed(2)}/month linear projection vs $
                    {guardCost.targetMonthlyUsd} target:{' '}
                    <strong
                      className={
                        guardCost.withinTarget === null
                          ? 'text-slate-500'
                          : guardCost.withinTarget
                            ? 'text-emerald-700'
                            : 'text-red-700'
                      }
                    >
                      {guardCost.withinTarget === null
                        ? 'unknown (partial coverage)'
                        : guardCost.withinTarget
                          ? 'within target'
                          : 'over target'}
                    </strong>
                  </span>
                </div>
                <table className="w-full text-left text-xs">
                  <thead className="text-[10px] uppercase tracking-wide text-slate-500">
                    <tr>
                      <th className="py-1.5 pr-3">Service</th>
                      <th className="py-1.5 pr-3">Meter</th>
                      <th className="py-1.5 pr-3 text-right">Usage</th>
                      <th className="py-1.5 pr-3 text-right">List cost</th>
                      <th className="py-1.5">Source</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {guardCost.lines.map((l) => (
                      <tr key={`${l.service}-${l.meter}`} title={l.note ?? ''}>
                        <td className="py-1.5 pr-3 font-medium text-slate-800">{l.service}</td>
                        <td className="py-1.5 pr-3 text-slate-600">{l.meter}</td>
                        <td className="py-1.5 pr-3 text-right font-mono text-slate-700">
                          {l.quantity === null ? 'unknown' : `${l.quantity} ${l.unit}`}
                        </td>
                        <td className="py-1.5 pr-3 text-right font-mono text-slate-900">
                          {l.costUsd === null ? 'unknown' : `$${l.costUsd.toFixed(6)}`}
                        </td>
                        <td className="py-1.5 text-[10px] font-bold uppercase text-slate-500">
                          {l.provenance}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <p className="text-[11px] text-slate-500">
                  {guardCost.priceVersion}. {guardCost.rateNote}
                </p>
              </>
            )}
          </div>
        )}

        {activeTab === 'notifications' && (
          <div className="space-y-2" aria-live="polite">
            {notifications.length === 0 ? (
              <p className="text-xs text-slate-500">No notifications recorded.</p>
            ) : (
              notifications.map((n) => {
                const badgeClass =
                  n.severity === 'critical'
                    ? 'border-red-200 bg-red-50 text-red-700'
                    : n.severity === 'warning'
                      ? 'border-amber-200 bg-amber-50 text-amber-800'
                      : 'border-emerald-200 bg-emerald-50 text-emerald-700';
                return (
                  <div
                    key={n.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50/70 px-3.5 py-2.5 text-xs"
                  >
                    <div className="flex items-center gap-2">
                      <span
                        className={`rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase ${badgeClass}`}
                      >
                        {n.severity}
                      </span>
                      <span className="text-slate-800">{n.message}</span>
                    </div>
                    <span className="font-mono text-[11px] text-slate-500">
                      {formatHumanUtc(n.recordedAtUtc)}
                    </span>
                  </div>
                );
              })
            )}
          </div>
        )}
      </div>
    </section>
  );
}
