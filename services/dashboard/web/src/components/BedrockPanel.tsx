import { useCallback, useEffect, useState } from 'react';
import { BellRing, BrainCircuit, RefreshCw } from 'lucide-react';
import { formatBedrockRate, formatMultiplier, formatTokens } from '../utils';

interface BedrockModel {
  readonly modelId: string;
  readonly label: string;
  readonly priced: boolean;
  readonly windowInputTokens: number;
  readonly windowOutputTokens: number;
  readonly currentUsdPerHour: number | null;
  readonly baselineUsdPerHour: number | null;
  readonly currentTokensPerHour: number;
  readonly baselineTokensPerHour: number;
  readonly multiplier: number | null;
  readonly last24hUsd: number | null;
  readonly status: 'spike' | 'elevated' | 'normal' | 'idle';
}

interface BedrockView {
  readonly observedAtUtc: string;
  readonly windowStartUtc: string;
  readonly windowEndUtc: string;
  readonly priceVersion: string;
  readonly models: readonly BedrockModel[];
}

interface BedrockAlert {
  readonly alertId: string;
  readonly label: string;
  readonly raisedAtUtc: string;
  readonly currentUsdPerHour: number | null;
  readonly multiplier: number | null;
  readonly windowTokens: number;
  readonly explanation: string;
}

const STATUS: Record<BedrockModel['status'], { readonly text: string; readonly style: string }> = {
  spike: { text: 'Spike', style: 'bg-red-100 text-red-800' },
  elevated: { text: 'Elevated', style: 'bg-amber-100 text-amber-800' },
  normal: { text: 'Normal', style: 'bg-emerald-100 text-emerald-800' },
  idle: { text: 'Idle', style: 'bg-slate-200 text-slate-700' },
};

const hhmm = (ts: string) => ts.slice(11, 16) + ' UTC';

export function BedrockPanel(props: { readonly bearerToken: string }) {
  const { bearerToken } = props;
  const [view, setView] = useState<BedrockView | null>(null);
  const [alerts, setAlerts] = useState<readonly BedrockAlert[]>([]);
  const [reason, setReason] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const focused = new URLSearchParams(window.location.search).get('panel') === 'bedrock';

  const load = useCallback(async () => {
    if (!bearerToken) return;
    setLoading(true);
    try {
      const res = await fetch('/api/bedrock', { headers: { authorization: `Bearer ${bearerToken}` } });
      if (res.ok) {
        const data = (await res.json()) as { view?: BedrockView | null; alerts?: BedrockAlert[]; reason?: string };
        setView(data.view ?? null);
        setAlerts(data.alerts ?? []);
        setReason(data.reason ?? null);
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

  useEffect(() => {
    if (focused) document.getElementById('bedrock-panel')?.scrollIntoView({ behavior: 'smooth' });
  }, [focused]);

  if (!bearerToken) return null;
  const models = [...(view?.models ?? [])].sort(
    (a, b) => ['spike', 'elevated', 'normal', 'idle'].indexOf(a.status) - ['spike', 'elevated', 'normal', 'idle'].indexOf(b.status),
  );
  const spiking = models.filter((m) => m.status === 'spike');

  return (
    <section
      id="bedrock-panel"
      aria-labelledby="bedrock-panel-title"
      className={`rounded-xl border bg-white p-5 shadow-sm ${spiking.length ? 'border-red-300' : 'border-slate-200'} ${focused ? 'ring-2 ring-sky-300' : ''}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="bedrock-panel-title" className="flex items-center gap-2 text-sm font-bold text-slate-900">
          <BrainCircuit className="h-4 w-4 text-violet-600" />
          AI spend · Amazon Bedrock tokens
          <span className="rounded-full bg-violet-100 px-2 py-0.5 text-[11px] font-semibold text-violet-800" data-testid="bedrock-alert-only">

          </span>
        </h2>
        <button
          type="button"
          onClick={() => void load()}
          className="inline-flex items-center gap-1 rounded-lg border border-slate-300 px-2.5 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} /> Refresh
        </button>
      </div>
      <p className="mt-1 text-xs text-slate-600">
        Every 5-minute sweep reads per-model token counts from CloudWatch, prices them at on-demand list price and
        compares the last 15 settled minutes with the previous 24 hours. A spike (5× baseline and at least $0.01/hr)
        sends one email per model per hour.
        {view && (
          <>
            {' '}Window {hhmm(view.windowStartUtc)}–{hhmm(view.windowEndUtc)} · price table {view.priceVersion} (modeled, before
            credits).
          </>
        )}
      </p>

      {spiking.length > 0 && (
        <div className="mt-3 flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800" data-testid="bedrock-spike-banner">
          <BellRing className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            <strong>{spiking.map((m) => m.label).join(', ')}</strong> spending {spiking.map((m) => formatBedrockRate(m.currentUsdPerHour)).join(', ')}
            {spiking[0]!.multiplier !== null ? `, ${formatMultiplier(spiking[0]!.multiplier)} baseline` : ', new usage'}. Find the
            application or agent calling it; Credit Guard will not change Bedrock for you.
          </span>
        </div>
      )}

      {models.length === 0 ? (
        <p className="mt-4 rounded-lg border border-dashed border-slate-300 px-3 py-4 text-center text-xs text-slate-500">
          {reason === 'bedrock-unavailable' || reason === 'bedrock-read-failed'
            ? 'Bedrock spend data is not available from this console yet.'
            : view
              ? 'No Bedrock model usage in this region in the last 24 hours.'
              : 'Waiting for the first Bedrock sweep (runs every 5 minutes).'}
        </p>
      ) : (
        <div className="mt-4 overflow-x-auto">
          <table className="w-full text-left text-xs" data-testid="bedrock-models">
            <thead className="text-[11px] uppercase tracking-wide text-slate-500">
              <tr>
                <th className="py-1.5 pr-3 font-semibold">Model</th>
                <th className="py-1.5 pr-3 font-semibold">Tokens (15 min)</th>
                <th className="py-1.5 pr-3 font-semibold">Now</th>
                <th className="py-1.5 pr-3 font-semibold">24 h baseline</th>
                <th className="py-1.5 pr-3 font-semibold">vs baseline</th>
                <th className="py-1.5 pr-3 font-semibold">Last 24 h</th>
                <th className="py-1.5 font-semibold">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {models.map((m) => (
                <tr key={m.modelId} className={m.status === 'spike' ? 'bg-red-50/60' : ''}>
                  <td className="py-2 pr-3">
                    <div className="font-semibold text-slate-900">{m.label}</div>
                    <div className="font-mono text-[10px] text-slate-500">{m.modelId}</div>
                  </td>
                  <td className="py-2 pr-3 font-mono text-slate-700">
                    {formatTokens(m.windowInputTokens)} in · {formatTokens(m.windowOutputTokens)} out
                  </td>
                  <td className="py-2 pr-3 font-semibold text-slate-900">
                    {m.priced ? formatBedrockRate(m.currentUsdPerHour) : `${formatTokens(m.currentTokensPerHour)} tok/hr`}
                  </td>
                  <td className="py-2 pr-3 text-slate-600">
                    {m.priced ? formatBedrockRate(m.baselineUsdPerHour) : `${formatTokens(m.baselineTokensPerHour)} tok/hr`}
                  </td>
                  <td className="py-2 pr-3 font-semibold text-slate-900">{m.multiplier === null ? 'new' : formatMultiplier(m.multiplier)}</td>
                  <td className="py-2 pr-3 text-slate-600">{m.last24hUsd === null ? 'unpriced' : formatBedrockRate(m.last24hUsd).replace('/hr', '')}</td>
                  <td className="py-2">
                    <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${STATUS[m.status].style}`}>{STATUS[m.status].text}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {alerts.length > 0 && (
        <div className="mt-4">
          <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Recent alerts (emailed)</h3>
          <ul className="mt-1.5 space-y-1.5">
            {alerts.slice(0, 4).map((a) => (
              <li key={a.alertId} className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700">
                <span className="font-semibold text-slate-900">{hhmm(a.raisedAtUtc)} · {a.label}</span> — {a.explanation}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
