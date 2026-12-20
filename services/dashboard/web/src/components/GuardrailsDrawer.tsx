import { useEffect, useState, type FormEvent } from 'react';
import { Shield, X } from 'lucide-react';
import type { OnboardingProfile } from '../types';

interface GuardrailsDrawerProps {
  readonly open: boolean;
  readonly onboarding: OnboardingProfile;
  readonly bearerToken: string;
  readonly onClose: () => void;
  readonly onSaved: () => void;
}

export function GuardrailsDrawer({
  open,
  onboarding,
  bearerToken,
  onClose,
  onSaved,
}: GuardrailsDrawerProps) {
  const [accountMode, setAccountMode] = useState<'free' | 'paid'>(onboarding.accountMode);
  const [monthlyBudgetUsd, setMonthlyBudgetUsd] = useState<string>(
    onboarding.monthlyBudgetUsd !== null ? String(onboarding.monthlyBudgetUsd) : '',
  );
  const [protectionStatus, setProtectionStatus] = useState<'opted-in' | 'protected' | 'unmanaged'>(
    onboarding.protectionStatus,
  );
  const [monitoredRegions, setMonitoredRegions] = useState<string>(
    (onboarding.monitoredRegions ?? [onboarding.region]).join(', '),
  );
  const [notificationContact, setNotificationContact] = useState<string>(
    onboarding.notificationContact ?? '',
  );
  const [saving, setSaving] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [windowHours, setWindowHours] = useState<string>('2');
  const [guardrailMessage, setGuardrailMessage] = useState<string | null>(null);
  const [recording, setRecording] = useState(false);

  useEffect(() => {
    setAccountMode(onboarding.accountMode);
    setMonthlyBudgetUsd(
      onboarding.monthlyBudgetUsd !== null ? String(onboarding.monthlyBudgetUsd) : '',
    );
    setProtectionStatus(onboarding.protectionStatus);
    setMonitoredRegions((onboarding.monitoredRegions ?? [onboarding.region]).join(', '));
    setNotificationContact(onboarding.notificationContact ?? '');
  }, [onboarding]);

  if (!open) return null;

  // FR-02/FR-17: conservative-only edits written to the trusted workload intent in AWS.
  async function recordGuardrail(kind: 'planned' | 'protected-window' | 'mark-protected') {
    if (recording) return;
    setGuardrailMessage(null);
    const hours = Number(windowHours);
    if (kind !== 'mark-protected' && (!Number.isFinite(hours) || hours <= 0 || hours > 168)) {
      setGuardrailMessage('Window must be between 0 and 168 hours.');
      return;
    }
    const startUtc = new Date().toISOString();
    const endUtc = new Date(Date.now() + hours * 3_600_000).toISOString();
    const change =
      kind === 'planned'
        ? { addPlannedWorkWindow: { startUtc, endUtc } }
        : kind === 'protected-window'
          ? { addProtectedWindow: { startUtc, endUtc } }
          : { markProtected: true };
    setRecording(true);
    try {
      const res = await fetch('/api/intent-guardrails', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${bearerToken}` },
        body: JSON.stringify(change),
      });
      const body = (await res.json()) as { accepted?: boolean; reason?: string; changes?: string[] };
      setGuardrailMessage(
        body.accepted
          ? `Recorded in AWS: ${(body.changes ?? []).join('; ')}`
          : `Not recorded: ${body.reason ?? `HTTP ${res.status}`}`,
      );
      if (body.accepted) onSaved();
    } catch {
      setGuardrailMessage('Network error recording guardrail.');
    } finally {
      setRecording(false);
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setStatusMessage(null);
    try {
      const res = await fetch('/api/onboarding', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${bearerToken}`,
        },
        body: JSON.stringify({
          accountMode,
          monthlyBudgetUsd: monthlyBudgetUsd.trim() === '' ? null : Number(monthlyBudgetUsd),
          protectionStatus,
          monitoredRegions: monitoredRegions
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
          notificationContact: notificationContact.trim(),
        }),
      });
      if (!res.ok) {
        setStatusMessage('Failed to save onboarding guardrails.');
      } else {
        setStatusMessage('Guardrails updated (mutations remain locked by default).');
        onSaved();
      }
    } catch {
      setStatusMessage('Network error saving guardrails.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-slate-900/35 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="drawer-heading"
    >
      <div className="flex h-full w-full max-w-md flex-col border-l border-slate-200 bg-white shadow-xl">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
          <div className="flex items-center gap-2">
            <Shield className="h-4.5 w-4.5 text-slate-700" />
            <h2 id="drawer-heading" className="text-base font-bold text-slate-900">
              Onboarding &amp; Budget Guardrails
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-500 transition hover:bg-slate-100 hover:text-slate-700"
            aria-label="Close guardrails settings"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="flex-1 space-y-4 overflow-y-auto p-5">
          <div>
            <label htmlFor="account-mode" className="block text-xs font-semibold text-slate-700">
              Account Mode
            </label>
            <select
              id="account-mode"
              name="accountMode"
              value={accountMode}
              onChange={(e) => setAccountMode(e.target.value as 'free' | 'paid')}
              className="mt-1.5 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
            >
              <option value="free">Free Plan (Credit Runway)</option>
              <option value="paid">Paid Plan (Monthly Budget)</option>
            </select>
          </div>

          <div>
            <label htmlFor="monthly-budget" className="block text-xs font-semibold text-slate-700">
              Monthly Budget (USD)
            </label>
            <input
              id="monthly-budget"
              name="monthlyBudgetUsd"
              type="number"
              min={0}
              step={1}
              value={monthlyBudgetUsd}
              onChange={(e) => setMonthlyBudgetUsd(e.target.value)}
              className="mt-1.5 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-sm text-slate-900"
            />
          </div>

          <div>
            <label
              htmlFor="protection-status"
              className="block text-xs font-semibold text-slate-700"
            >
              Workload Protection Status
            </label>
            <select
              id="protection-status"
              name="protectionStatus"
              value={protectionStatus}
              onChange={(e) =>
                setProtectionStatus(e.target.value as 'opted-in' | 'protected' | 'unmanaged')
              }
              className="mt-1.5 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
            >
              <option value="opted-in">Opted-In (Ask Before Cap)</option>
              <option value="protected">Protected (Never Cap)</option>
            </select>
          </div>

          <div>
            <label
              htmlFor="monitored-regions"
              className="block text-xs font-semibold text-slate-700"
            >
              Monitored Regions
            </label>
            <input
              id="monitored-regions"
              name="monitoredRegions"
              type="text"
              value={monitoredRegions}
              onChange={(e) => setMonitoredRegions(e.target.value)}
              className="mt-1.5 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-sm text-slate-900"
            />
          </div>

          <div>
            <label
              htmlFor="notification-contact"
              className="block text-xs font-semibold text-slate-700"
            >
              Notification Contact (SNS Email)
            </label>
            <input
              id="notification-contact"
              name="notificationContact"
              type="email"
              value={notificationContact}
              onChange={(e) => setNotificationContact(e.target.value)}
              className="mt-1.5 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
            />
          </div>

          <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-900">
            <div className="font-semibold">Protected Windows</div>
            <p className="mt-0.5">{onboarding.protectedWindowSummary}</p>
          </div>

          <div className="space-y-2 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-slate-800">
            <div className="font-semibold">Workload guardrails (written to AWS)</div>
            <p className="text-slate-600">
              These edits can only make Credit Guard more cautious. Loosening protection stays in the
              reviewed bootstrap CLI.
            </p>
            <label htmlFor="guardrail-hours" className="block font-semibold text-slate-700">
              Draft window length (hours from now; nothing is saved until you click an action below)
            </label>
            <input
              id="guardrail-hours"
              type="number"
              min="0.25"
              max="168"
              step="0.25"
              value={windowHours}
              onChange={(e) => setWindowHours(e.target.value)}
              className="w-28 rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-sm text-slate-900"
            />
            <div className="flex flex-wrap gap-2 pt-1">
              <button
                type="button"
                onClick={() => void recordGuardrail('planned')}
                disabled={recording}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-50"
              >
                Declare planned work
              </button>
              <button
                type="button"
                onClick={() => void recordGuardrail('protected-window')}
                disabled={recording}
                className="rounded-lg border border-emerald-300 bg-white px-3 py-1.5 font-semibold text-emerald-800 hover:bg-emerald-50 disabled:opacity-50"
              >
                Add protected window
              </button>
              <button
                type="button"
                onClick={() => void recordGuardrail('mark-protected')}
                disabled={recording}
                className="rounded-lg border border-red-300 bg-white px-3 py-1.5 font-semibold text-red-800 hover:bg-red-50 disabled:opacity-50"
              >
                Mark workload protected
              </button>
            </div>
            {guardrailMessage && (
              <div role="status" className="text-slate-700">
                {guardrailMessage}
              </div>
            )}
          </div>

          {statusMessage && (
            <div
              role="status"
              className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-medium text-slate-800"
            >
              {statusMessage}
            </div>
          )}

          <div className="flex items-center justify-end gap-2 border-t border-slate-200 pt-4">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
            >
              {saving ? 'Saving…' : 'Save Onboarding Guardrails'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
