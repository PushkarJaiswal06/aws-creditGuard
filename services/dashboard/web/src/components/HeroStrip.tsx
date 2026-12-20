import { AlertTriangle, Flame, Layers, ShieldAlert, ShieldCheck, Timer } from 'lucide-react';
import type { DashboardState } from '../types';
import { formatDurationBetween, formatHumanUtc, formatUsdAmount } from '../utils';

interface HeroStripProps {
  readonly state: DashboardState;
  readonly onConfigureGuardrails?: () => void;
}

export function HeroStrip({ state, onConfigureGuardrails }: HeroStripProps) {
  const forecast = state.forecast;
  const isPaid = state.onboarding.accountMode === 'paid' || forecast?.accountMode === 'paid';
  const freeRunway = forecast?.freeRunway;
  const paidExposure = forecast?.paidExposure;

  // Compute SVG progress ring strictly from stated denominators; never invent balances or percentages.
  let ringPercent = 0;
  let ringColor = '#94A3B8'; // slate for unknown
  let ringCenterPrimary = 'Unknown';
  let ringCenterSub = 'missing data';

  if (!isPaid && freeRunway) {
    const remaining = Number(freeRunway.availableCreditsUsd.displayUsd);
    const statedGrantTotal =
      typeof state.onboarding.creditGrantTotalUsd === 'number' && state.onboarding.creditGrantTotalUsd > 0
        ? state.onboarding.creditGrantTotalUsd
        : null;
    if (statedGrantTotal !== null && Number.isFinite(remaining)) {
      ringPercent = Math.min(100, Math.max(0, Math.round((remaining / statedGrantTotal) * 100)));
      ringColor =
        remaining <= 0 ||
        freeRunway.limitingFactor === 'credit-depletion' ||
        freeRunway.eventReserveStatus?.canCoverReserve === false
          ? '#DC2626'
          : freeRunway.limitingFactor === 'plan-expiry'
            ? '#D97706'
            : '#059669';
    } else if (remaining === 0) {
      ringPercent = 0;
      ringColor = '#DC2626';
    }
    ringCenterPrimary = formatDurationBetween(
      forecast?.referenceUtc,
      freeRunway.effectiveRunwayEndUtc ?? freeRunway.planExpiresAtUtc,
    );
    ringCenterSub = statedGrantTotal !== null ? `of $${statedGrantTotal.toFixed(0)}` : 'no grant base';
  } else if (isPaid && paidExposure) {
    const rawBudget = paidExposure.budgetLimitUsd
      ? Number(paidExposure.budgetLimitUsd.displayUsd)
      : state.onboarding.monthlyBudgetUsd;
    const projected = Number(paidExposure.projectedNetCashExposureUsd.displayUsd);
    if (rawBudget !== null && rawBudget > 0 && Number.isFinite(projected)) {
      ringPercent = Math.min(100, Math.max(0, Math.round((projected / rawBudget) * 100)));
      ringColor = ringPercent >= 90 ? '#DC2626' : ringPercent >= 65 ? '#D97706' : '#059669';
      ringCenterPrimary = `${ringPercent}%`;
      ringCenterSub = 'of budget';
    } else {
      ringPercent = 0;
      ringColor = '#94A3B8';
      ringCenterPrimary = 'No budget';
      ringCenterSub = 'limit unset';
    }
  }

  const radius = 36;
  const circumference = 2 * Math.PI * radius;
  const strokeDashoffset = circumference - (ringPercent / 100) * circumference;

  // Sub-cent burn stays visible ($0.0008/hr) instead of rounding to $0.00.
  const burnRateUsd = formatUsdAmount(
    forecast?.estimatedHourlyBurnUsd ?? state.incident?.baselineComparison.observedHourlyCostUsd ?? null,
  );

  const cutoffLabel = freeRunway
    ? formatHumanUtc(freeRunway.effectiveRunwayEndUtc ?? freeRunway.planExpiresAtUtc)
    : state.onboarding.creditExpiresAtUtc
      ? formatHumanUtc(state.onboarding.creditExpiresAtUtc)
      : 'Unknown (expiry not provided)';

  const protectedItem = state.protectedWorkloads?.[0] ?? null;
  const protectedReserveUsd =
    protectedItem?.reservedBudgetUsd ??
    freeRunway?.eventReserveStatus?.reservedUsd.displayUsd ??
    null;

  const avoidableUsd =
    state.proposal?.expectedEffects.estimatedAvoidableCostUsd.displayUsd ??
    forecast?.modeledAvoidableSpendUsd?.displayUsd ??
    state.incident?.baselineComparison.projectedHorizonGrossCostUsd.displayUsd ??
    null;

  const waitingImpact = state.proposal?.waitingWorkImpact ?? state.incident?.waitingWorkImpact ?? null;
  const queuedItems = waitingImpact?.queuedItems ?? null;
  const backlogTrend = waitingImpact?.backlogTrend ?? 'not-applicable';
  // 'halted' is the proposal's prediction (what a pause would do), not the workload's state now.
  const backlogLabel =
    backlogTrend === 'growing'
      ? 'Backlog growing'
      : backlogTrend === 'halted'
        ? 'If paused: processing halts'
        : backlogTrend === 'draining'
          ? 'Backlog draining'
          : 'No queue impact';
  const restoredNow = state.proposalStatus === 'undo-verified';
  const pausedNow = state.proposalStatus === 'verified-applied';

  const primaryBalanceLabel = isPaid
    ? paidExposure
      ? `$${paidExposure.projectedNetCashExposureUsd.displayUsd}`
      : 'Unknown'
    : freeRunway
      ? `$${freeRunway.availableCreditsUsd.displayUsd}`
      : state.onboarding.creditRemainingUsd !== null
        ? `$${state.onboarding.creditRemainingUsd.toFixed(2)}`
        : 'Unknown';

  return (
    <section aria-label="Operational KPI Summary" className="grid grid-cols-1 gap-4 md:grid-cols-3">
      {/* Card 1: Credit Runway / Paid Exposure Gauge */}
      <article className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-5 shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-xs font-semibold tracking-wider text-slate-500 uppercase">
              {isPaid ? 'Paid Budget Exposure' : 'Free-Plan Credit Runway'}
            </p>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="font-mono text-2xl font-bold text-slate-900">
                {primaryBalanceLabel}
              </span>
              <span className="text-xs font-medium text-slate-500">
                {isPaid
                  ? paidExposure
                    ? 'projected net cash'
                    : 'no billing snapshot'
                  : freeRunway || state.onboarding.creditRemainingUsd !== null
                    ? 'credits left'
                    : 'balance missing'}
              </span>
            </div>
          </div>

          <div className="relative flex h-20 w-20 shrink-0 items-center justify-center">
            <svg viewBox="0 0 88 88" className="h-20 w-20 -rotate-90" aria-hidden="true">
              <circle
                cx="44"
                cy="44"
                r={radius}
                fill="none"
                stroke="#E2E8F0"
                strokeWidth="7"
              />
              <circle
                cx="44"
                cy="44"
                r={radius}
                fill="none"
                stroke={ringColor}
                strokeWidth="7"
                strokeLinecap="round"
                strokeDasharray={circumference}
                strokeDashoffset={strokeDashoffset}
              />
            </svg>
            <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
              <span className="font-mono text-[11px] font-bold text-slate-900">
                {ringCenterPrimary}
              </span>
              <span className="text-[9px] font-medium text-slate-500">
                {ringCenterSub}
              </span>
            </div>
          </div>
        </div>

        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3 text-xs">
          <span className="inline-flex items-center gap-1 font-medium text-slate-700">
            <Flame className="h-3.5 w-3.5 text-red-600" />
            Burn:{' '}
            <span className="font-mono font-semibold text-red-600">
              {burnRateUsd !== null ? `$${burnRateUsd}/hr` : 'Unknown (no telemetry)'}
            </span>
          </span>
          <span className="inline-flex items-center gap-1 text-slate-600">
            <Timer className="h-3.5 w-3.5 text-slate-400" />
            {isPaid
              ? paidExposure
                ? `Billed $${paidExposure.billedToDateUsd.displayUsd}`
                : 'Billed unknown'
              : `Cutoff: ${cutoffLabel}`}
          </span>
        </div>

        {!isPaid && freeRunway?.eventReserveStatus && (
          <div
            className={`mt-2.5 rounded-lg border px-2.5 py-1.5 text-xs ${
              freeRunway.eventReserveStatus.canCoverReserve
                ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                : 'border-red-200 bg-red-50 text-red-800'
            }`}
          >
            {freeRunway.eventReserveStatus.canCoverReserve ? (
              <span>
                Reserve covered for <strong>{freeRunway.eventReserveStatus.slotName}</strong>
              </span>
            ) : (
              <span>
                Shortfall{' '}
                <strong className="font-mono">
                  ${freeRunway.eventReserveStatus.projectedShortfallUsd.displayUsd}
                </strong>{' '}
                for <strong>{freeRunway.eventReserveStatus.slotName}</strong> at current burn
              </span>
            )}
          </div>
        )}
      </article>

      {/* Card 2: Protected Workload Shield */}
      <article className="flex flex-col justify-between rounded-xl border border-emerald-200 bg-white p-5 shadow-[0_1px_2px_rgba(15,23,42,0.04)] ring-1 ring-emerald-500/10">
        {protectedItem ? (
          <>
            <div>
              <div className="flex items-start justify-between gap-2">
                <p className="text-xs font-semibold tracking-wider text-emerald-700 uppercase">
                  Protected Workload Shield
                </p>
                <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700">
                  <ShieldCheck className="h-3.5 w-3.5" />
                  {protectedItem.protectionStatus.toUpperCase()}
                </span>
              </div>

              <h2 className="mt-1.5 text-lg font-bold text-slate-900">
                {protectedItem.displayName}
              </h2>
              <p className="mt-0.5 font-mono text-xs text-slate-500">{protectedItem.resourceId}</p>
            </div>

            <div className="mt-3 rounded-lg border border-emerald-200/80 bg-emerald-50/70 px-3 py-2 text-xs text-emerald-900">
              <div className="flex items-center justify-between font-semibold">
                <span>{protectedItem.policyDecision}</span>
                <span className="font-mono">{protectedItem.windowLabel}</span>
              </div>
              <p className="mt-1 text-emerald-800">
                {protectedReserveUsd !== null ? (
                  <>
                    Reserve (<span className="font-mono font-semibold">${protectedReserveUsd}</span>) is
                    explicitly preserved — outside action catalog.
                  </>
                ) : (
                  'No separate dollar reserve configured; workload remains outside action catalog.'
                )}
              </p>
            </div>

            <div className="mt-3 flex items-center justify-between border-t border-slate-100 pt-3 text-xs text-slate-600">
              <span>
                Last gate:{' '}
                <code className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] text-slate-800">
                  {protectedItem.lastOutcome}
                </code>
              </span>
              <span className="font-medium text-emerald-700">
                {protectedItem.unchangedStateConfirmed ? 'Unchanged state verified' : 'State unconfirmed'}
              </span>
            </div>
          </>
        ) : (
          <div className="flex h-full flex-col justify-between">
            <div>
              <p className="text-xs font-semibold tracking-wider text-slate-500 uppercase">
                Protected Workload Shield
              </p>
              <h2 className="mt-1.5 text-lg font-bold text-slate-900">
                No protected workload configured
              </h2>
              <p className="mt-1 text-xs text-slate-600">
                Mark a workload protected or add a protected window, and Cedar will refuse every action on it.
              </p>
              {onConfigureGuardrails && (
                <button
                  type="button"
                  onClick={onConfigureGuardrails}
                  className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-50"
                >
                  <ShieldCheck className="h-3.5 w-3.5 text-emerald-600" />
                  Configure guardrails
                </button>
              )}
            </div>
            <div className="mt-3 border-t border-slate-100 pt-3 text-xs text-slate-500">
              Reserve: Unknown / none configured
            </div>
          </div>
        )}
      </article>

      {/* Card 3: Avoidable Impact & Queue Health */}
      <article className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-5 shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
        <div>
          <div className="flex items-start justify-between gap-2">
            <p className="text-xs font-semibold tracking-wider text-slate-500 uppercase">
              Modeled Avoidable Impact
            </p>
            <span
              className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${
                backlogTrend === 'growing'
                  ? 'border-red-200 bg-red-50 text-red-700'
                  : 'border-amber-200 bg-amber-50 text-amber-800'
              }`}
            >
              <AlertTriangle className="h-3 w-3" />
              {backlogLabel}
            </span>
          </div>

          <div className="mt-1.5 flex items-baseline gap-2">
            <span className="font-mono text-3xl font-bold tracking-tight text-slate-900">
              {avoidableUsd !== null ? `$${avoidableUsd}` : 'Unknown'}
            </span>
            <span className="text-xs font-medium text-slate-500">
              {avoidableUsd !== null
                ? state.proposal?.expectedEffects.horizonHours != null
                  ? `avoidable over ${state.proposal.expectedEffects.horizonHours}h`
                  : 'avoidable (no active proposal horizon)'
                : 'missing price/telemetry'}
            </span>
          </div>
        </div>

        <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5">
          <div className="flex items-center justify-between text-xs">
            <span className="inline-flex items-center gap-1.5 font-semibold text-slate-800">
              <Layers className="h-3.5 w-3.5 text-slate-500" />
              <span className="font-mono">
                {queuedItems !== null ? queuedItems.toLocaleString('en-US') : 'Unknown'}
              </span>{' '}
              queued SQS messages
            </span>
            <span className="text-[11px] font-semibold text-slate-600">
              {restoredNow
                ? 'Now: restored, processing normally'
                : pausedNow
                  ? 'Now: paused, messages wait in the queue'
                  : backlogTrend === 'halted'
                    ? 'Predicted if paused'
                    : backlogLabel}
            </span>
          </div>
          <p className="mt-1 text-xs text-slate-600">
            {waitingImpact?.queueName ? (
              <>
                Queue <span className="font-mono">{waitingImpact.queueName}</span> · Oldest item{' '}
                <span className="font-mono">
                  {waitingImpact.oldestItemAgeSeconds !== null
                    ? `${waitingImpact.oldestItemAgeSeconds}s`
                    : 'unknown'}
                </span>
              </>
            ) : (
              'No SQS queue evidence attached.'
            )}
          </p>
        </div>

        <div className="mt-3 flex items-center justify-between border-t border-slate-100 pt-3 text-xs text-slate-600">
          <span>
            Throttling risk:{' '}
            <strong className="text-slate-800">{waitingImpact?.throttlingRisk ?? 'unknown'}</strong>
          </span>
          <span className="inline-flex items-center gap-1 text-slate-500">
            <ShieldAlert className="h-3.5 w-3.5" />
            Residual charges modeled
          </span>
        </div>
      </article>
    </section>
  );
}
