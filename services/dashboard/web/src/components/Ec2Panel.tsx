import { useCallback, useEffect, useState } from 'react';
import { Power, RefreshCw, RotateCcw, Server, ShieldAlert, XCircle } from 'lucide-react';

interface Ec2View {
  readonly resourceId: string;
  readonly instanceRef: string;
  readonly displayName: string | null;
  readonly instanceType: string;
  readonly state: string;
  readonly launchTimeUtc: string;
  readonly protection: 'opted-in' | 'protected' | 'unmanaged';
  readonly runningHourlyUsd: string | null;
  readonly assessmentStatus: string;
  readonly explanation: string;
  readonly blockedReasons: readonly string[];
  readonly detectedVia: 'eventbridge' | 'sweep';
  readonly launchToDetectSeconds: number | null;
  readonly lastSweepUtc: string;
  readonly openCaseId: string | null;
}

interface Ec2Coverage {
  readonly region: string;
  readonly lambdaTargets: number;
  readonly lambdaCap: number;
  readonly ec2Instances: number;
  readonly ec2SweepCap: number;
}

interface Ec2Case {
  readonly caseId: string;
  readonly instanceRef: string;
  readonly displayName: string | null;
  readonly instanceType: string;
  readonly status: string;
  readonly lastReason: string;
  readonly explanation: string;
  readonly runningHourlyUsd: string;
  readonly residualHourlyUsd: string;
  readonly approvedBy: string | null;
  readonly createdAtUtc: string;
  readonly updatedAtUtc: string;
  readonly events: readonly { readonly atUtc: string; readonly status: string; readonly reason: string }[];
  readonly evidence: readonly { readonly evidenceId: string; readonly kind: string; readonly summary: string }[];
  readonly proposal: {
    readonly proposalDigest: string;
    readonly expiresAtUtc: string;
    readonly horizonHours: string;
    readonly estimatedAvoidableUsd: string;
    readonly residualChargesNote: string;
    readonly undoLimitsNote: string;
  } | null;
}

const STATUS_STYLE: Record<string, string> = {
  'awaiting-approval': 'bg-amber-100 text-amber-800',
  approved: 'bg-sky-100 text-sky-800',
  stopping: 'bg-sky-100 text-sky-800',
  'stopped-verified': 'bg-emerald-100 text-emerald-800',
  'restored-verified': 'bg-emerald-100 text-emerald-800',
  refused: 'bg-slate-200 text-slate-700',
  declined: 'bg-slate-200 text-slate-700',
  expired: 'bg-slate-200 text-slate-700',
  'stop-unverified': 'bg-red-100 text-red-800',
  'undo-unverified': 'bg-red-100 text-red-800',
};

function short(ts: string): string {
  return ts.replace('T', ' ').replace(/:\d\dZ$/, 'Z');
}

export function Ec2Panel(props: { readonly bearerToken: string; readonly onOpenSignIn: () => void }) {
  const { bearerToken, onOpenSignIn } = props;
  const [views, setViews] = useState<readonly Ec2View[]>([]);
  const [cases, setCases] = useState<readonly Ec2Case[]>([]);
  const [coverage, setCoverage] = useState<Ec2Coverage | null>(null);
  const [loading, setLoading] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const focusCaseId = new URLSearchParams(window.location.search).get('ec2CaseId');

  const load = useCallback(async () => {
    if (!bearerToken) return;
    setLoading(true);
    try {
      const res = await fetch('/api/ec2', { headers: { authorization: `Bearer ${bearerToken}` } });
      if (res.ok) {
        const data = (await res.json()) as { views?: Ec2View[]; cases?: Ec2Case[]; coverage?: Ec2Coverage };
        setViews(data.views ?? []);
        setCases(data.cases ?? []);
        setCoverage(data.coverage ?? null);
      }
    } finally {
      setLoading(false);
    }
  }, [bearerToken]);

  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), 15_000);
    return () => window.clearInterval(t);
  }, [load]);

  const decide = async (c: Ec2Case, action: 'approve' | 'decline' | 'undo') => {
    if (!bearerToken) {
      onOpenSignIn();
      return;
    }
    if (!c.proposal) return;
    setBusy(`${c.caseId}:${action}`);
    setFeedback(null);
    try {
      const res = await fetch('/v1/approvals', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${bearerToken}` },
        body: JSON.stringify({ kind: 'ec2', action, caseId: c.caseId, proposalDigest: c.proposal.proposalDigest }),
      });
      const data = (await res.json().catch(() => ({}))) as { accepted?: boolean; outcome?: string; error?: string };
      if (!res.ok || data.error) {
        setFeedback({ ok: false, text: data.error ?? `Request failed (${res.status})` });
      } else {
        setFeedback({ ok: Boolean(data.accepted), text: `${action}: ${data.outcome ?? 'processed'}` });
      }
    } finally {
      setBusy(null);
      window.setTimeout(() => void load(), 1500);
    }
  };

  const ordered = [...cases].sort((a, b) =>
    a.caseId === focusCaseId ? -1 : b.caseId === focusCaseId ? 1 : b.createdAtUtc.localeCompare(a.createdAtUtc),
  );

  return (
    <section
      aria-labelledby="ec2-panel-title"
      className="rounded-xl border border-slate-200 bg-white p-4 shadow-[0_1px_2px_rgba(15,23,42,0.04)] sm:p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="ec2-panel-title" className="flex items-center gap-2 text-sm font-bold text-slate-900">
          <Server className="h-4 w-4 text-slate-600" />
          EC2 instances · forgotten-instance watch
        </h2>
        <button
          type="button"
          onClick={() => void load()}
          className="inline-flex items-center gap-1 rounded-lg border border-slate-300 px-2.5 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} /> Refresh
        </button>
      </div>
      <p className="mt-1 text-xs text-slate-600" data-testid="coverage">
        {coverage ? (
          <>
            Watching <strong>{coverage.lambdaTargets}</strong> Lambda function{coverage.lambdaTargets === 1 ? '' : 's'} (up to{' '}
            {coverage.lambdaCap}, x86 priced) and <strong>{coverage.ec2Instances}</strong> EC2 instance
            {coverage.ec2Instances === 1 ? '' : 's'} (each sweep checks up to {coverage.ec2SweepCap}) in {coverage.region}.
            Bedrock token spend is watched below (alert-only); other services are not monitored yet.{' '}
          </>
        ) : (
          'Coverage is loading. '
        )}
        Only instances tagged <code>credit-guard:opt-in=true</code> can be stopped, and each stop needs your MFA approval
        of the exact proposal. Undo starts the instance again.
      </p>

      {feedback && (
        <p
          className={`mt-3 rounded-lg border px-3 py-2 text-xs font-medium ${
            feedback.ok ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-red-200 bg-red-50 text-red-700'
          }`}
        >
          {feedback.text}
        </p>
      )}

      {ordered.length > 0 && (
        <div className="mt-4 space-y-3">
          {ordered.slice(0, 6).map((c) => (
            <div key={c.caseId} className="rounded-lg border border-slate-200 bg-slate-50 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs font-semibold text-slate-900">
                  {c.displayName ?? c.instanceRef} <span className="font-mono text-slate-500">({c.instanceType})</span>
                </div>
                <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${STATUS_STYLE[c.status] ?? 'bg-slate-200 text-slate-700'}`}>
                  {c.status}
                </span>
              </div>
              <p className="mt-1.5 text-xs text-slate-700">{c.explanation}</p>
              {c.proposal && (
                <p className="mt-1 text-xs text-slate-600">
                  Stop saves about <strong>${c.proposal.estimatedAvoidableUsd}</strong> over {c.proposal.horizonHours}h
                  (${c.runningHourlyUsd}/h running, ${c.residualHourlyUsd}/h EBS continues). {c.proposal.undoLimitsNote}
                </p>
              )}
              <p className="mt-1 text-[11px] text-slate-500">Latest: {c.lastReason}</p>
              <div className="mt-1.5 flex flex-wrap gap-1">
                {c.evidence.map((e) => (
                  <span key={e.evidenceId} title={e.summary} className="rounded bg-white px-1.5 py-0.5 font-mono text-[10px] text-slate-600 ring-1 ring-slate-200">
                    {e.kind}
                  </span>
                ))}
              </div>
              <div className="mt-2.5 flex flex-wrap gap-2">
                {c.status === 'awaiting-approval' && (
                  <>
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => void decide(c, 'approve')}
                      className="inline-flex items-center gap-1 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
                    >
                      <Power className="h-3.5 w-3.5" /> Approve stop
                    </button>
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => void decide(c, 'decline')}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-white disabled:opacity-50"
                    >
                      <XCircle className="h-3.5 w-3.5" /> Decline
                    </button>
                    {c.proposal && (
                      <span className="self-center text-[11px] text-slate-500">expires {short(c.proposal.expiresAtUtc)}</span>
                    )}
                  </>
                )}
                {c.status === 'stopped-verified' && (
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void decide(c, 'undo')}
                    className="inline-flex items-center gap-1 rounded-lg bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-800 disabled:opacity-50"
                  >
                    <RotateCcw className="h-3.5 w-3.5" /> Undo (start again)
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="mt-4 overflow-x-auto">
        <table className="w-full text-left text-xs">
          <thead className="text-[11px] uppercase tracking-wide text-slate-500">
            <tr>
              <th className="py-1.5 pr-3">Instance</th>
              <th className="py-1.5 pr-3">State</th>
              <th className="py-1.5 pr-3">$/h</th>
              <th className="py-1.5 pr-3">Policy</th>
              <th className="py-1.5 pr-3">Assessment</th>
              <th className="py-1.5 pr-3">Detected</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {views.length === 0 && (
              <tr>
                <td colSpan={6} className="py-3 text-slate-500">
                  No EC2 instances seen in this region yet.
                </td>
              </tr>
            )}
            {views.map((v) => (
              <tr key={v.resourceId} title={v.explanation}>
                <td className="py-1.5 pr-3 font-medium text-slate-900">
                  {v.displayName ?? v.instanceRef} <span className="font-mono text-slate-500">{v.instanceType}</span>
                </td>
                <td className="py-1.5 pr-3">{v.state}</td>
                <td className="py-1.5 pr-3 font-mono">{v.runningHourlyUsd ?? '-'}</td>
                <td className="py-1.5 pr-3">
                  {v.protection === 'protected' ? (
                    <span className="inline-flex items-center gap-1 text-slate-700">
                      <ShieldAlert className="h-3 w-3" /> protected
                    </span>
                  ) : (
                    v.protection
                  )}
                </td>
                <td className="py-1.5 pr-3">{v.assessmentStatus}</td>
                <td className="py-1.5 pr-3 text-slate-600">
                  {v.detectedVia === 'eventbridge' ? 'event' : 'sweep'}
                  {v.launchToDetectSeconds !== null ? ` · ${v.launchToDetectSeconds}s after launch` : ''}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
