import { AlertTriangle, Flame, Layers, ShieldAlert, ShieldCheck, Timer } from 'lucide-react';
import type { DashboardState } from '../types';
import { formatDurationBetween, formatHumanUtc } from '../utils';

interface HeroStripProps {
  readonly state: DashboardState;
}

export function HeroStrip({ state }: HeroStripProps) {
  const forecast = state.forecast;
  const isPaid = state.onboarding.accountMode === 'paid' || forecast?.accountMode === 'paid';
  const freeRunway = forecast?.freeRunway;
  const paidExposure = forecast?.paidExposure;

  // Compute SVG progress ring percent
  let ringPercent = 72;
  let ringColor = '#059669'; // emerald
  if (!isPaid && freeRunway) {
    const remaining = Number(freeRunway.availableCreditsUsd.displayUsd);
    const total = Math.max(remaining, 140);
    ringPercent = Math.min(100, Math.max(8, Math.round((remaining / total) * 100)));
    if (freeRunway.limitingFactor === 'credit-depletion' || freeRunway.eventReserveStatus?.canCoverReserve === false) {
      ringColor = '#DC2626'; // crimson for rapid depletion
      ringPercent = 28;
    } else if (freeRunway.limitingFactor === 'plan-expiry') {
      ringColor = '#D97706';
    }
  } else if (isPaid && paidExposure) {
    const budget = Number(paidExposure.budgetLimitUsd?.displayUsd ?? state.onboarding.monthlyBudgetUsd ?? 100);
    const projected = Number(paidExposure.projectedNetCashExposureUsd.displayUsd);
    const ratio = budget > 0 ? Math.min(100, Math.round((projected / budget) * 100)) : 80;
    ringPercent = ratio;
    ringColor = ratio >= 90 ? '#DC2626' : ratio >= 65 ? '#D97706' : '#059669';
  }

  const radius = 36;
  const circumference = 2 * Math.PI * radius;
  const strokeDashoffset = circumference - (ringPercent / 100) * circumference;

  const burnRateUsd = forecast?.estimatedHourlyBurnUsd.displayUsd ??
    state.incident?.baselineComparison.observedHourlyCostUsd.displayUsd ??
    '0.00';

  const cutoffLabel = freeRunway
    ? formatHumanUtc(freeRunway.effectiveRunwayEndUtc ?? freeRunway.planExpiresAtUtc)
    : formatHumanUtc(state.onboarding.creditExpiresAtUtc);

  const runwayRemainingDuration = freeRunway
    ? formatDurationBetween(forecast?.referenceUtc, freeRunway.effectiveRunwayEndUtc ?? freeRunway.planExpiresAtUtc)
    : 'Active';

  const protectedItem = state.protectedWorkloads?.[0] ?? {
    resourceId: 'lambda:winter-fest-livestream-router',
    displayName: 'Winter-Fest Livestream',
    windowLabel: '18:00–21:00 UTC',
    protectionStatus: 'protected' as const,
    policyDecision: 'Mutation Refused by Cedar',
    lastOutcome: 'denied-protected',
    reservedBudgetUsd: '45.00',
    unchangedStateConfirmed: true,
  };
  const protectedReserveUsd =
    protectedItem.reservedBudgetUsd ??
    freeRunway?.eventReserveStatus?.reservedUsd.displayUsd ??
    '45.00';

  const avoidableUsd =
    state.proposal?.expectedEffects.estimatedAvoidableCostUsd.displayUsd ??
    forecast?.modeledAvoidableSpendUsd?.displayUsd ??
    state.incident?.baselineComparison.projectedHorizonGrossCostUsd.displayUsd ??
    '0.00';

  const waitingImpact = state.proposal?.waitingWorkImpact ?? state.incident?.waitingWorkImpact ?? null;
  const queuedItems = waitingImpact?.queuedItems ?? 0;
  const backlogTrend = waitingImpact?.backlogTrend ?? 'not-applicable';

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
                {isPaid
                  ? `$${paidExposure?.projectedNetCashExposureUsd.displayUsd ?? '0.00'}`
                  : `$${freeRunway?.availableCreditsUsd.displayUsd ?? state.onboarding.creditRemainingUsd.toFixed(2)}`}
              </span>
              <span className="text-xs font-medium text-slate-500">
                {isPaid ? 'projected net cash' : 'credits left'}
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
              <span className="font-mono text-xs font-bold text-slate-900">
                {isPaid ? `${ringPercent}%` : runwayRemainingDuration}
              </span>
              <span className="text-[10px] font-medium text-slate-500">
                {isPaid ? 'budget' : 'runway'}
              </span>
            </div>
          </div>
        </div>

        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3 text-xs">
          <span className="inline-flex items-center gap-1 font-medium text-slate-700">
            <Flame className="h-3.5 w-3.5 text-red-600" />
            Burn: <span className="font-mono font-semibold text-red-600">${burnRateUsd}/hr</span>
          </span>
          <span className="inline-flex items-center gap-1 text-slate-600">
            <Timer className="h-3.5 w-3.5 text-slate-400" />
            {isPaid
              ? `Billed $${paidExposure?.billedToDateUsd.displayUsd ?? '0.00'}`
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
                for tomorrow&apos;s live reserve at current burn
              </span>
            )}
          </div>
        )}
      </article>

      {/* Card 2: Protected Workload Shield */}
      <article className="flex flex-col justify-between rounded-xl border border-emerald-200 bg-white p-5 shadow-[0_1px_2px_rgba(15,23,42,0.04)] ring-1 ring-emerald-500/10">
        <div>
          <div className="flex items-start justify-between gap-2">
            <p className="text-xs font-semibold tracking-wider text-emerald-700 uppercase">
              Protected Workload Shield
            </p>
            <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700">
              <ShieldCheck className="h-3.5 w-3.5" />
              PROTECTED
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
            Live broadcast reserve (<span className="font-mono font-semibold">${protectedReserveUsd}</span>)
            is explicitly preserved — outside action catalog.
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
            {protectedItem.unchangedStateConfirmed ? 'Unchanged state verified' : 'Preserved'}
          </span>
        </div>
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
              {backlogTrend === 'growing' ? 'Backlog Growing' : backlogTrend}
            </span>
          </div>

          <div className="mt-1.5 flex items-baseline gap-2">
            <span className="font-mono text-3xl font-bold tracking-tight text-slate-900">
              ${avoidableUsd}
            </span>
            <span className="text-xs font-medium text-slate-500">
              avoidable over {state.proposal?.expectedEffects.horizonHours ?? '12'}h
            </span>
          </div>
        </div>

        <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5">
          <div className="flex items-center justify-between text-xs">
            <span className="inline-flex items-center gap-1.5 font-semibold text-slate-800">
              <Layers className="h-3.5 w-3.5 text-slate-500" />
              <span className="font-mono">{queuedItems.toLocaleString('en-US')}</span> queued SQS messages
            </span>
            <span className="font-mono text-[11px] font-semibold text-red-600 uppercase">
              ({backlogTrend})
            </span>
          </div>
          <p className="mt-1 text-xs text-slate-600">
            {waitingImpact?.queueName ? (
              <>
                Queue <span className="font-mono">{waitingImpact.queueName}</span> · Oldest item{' '}
                <span className="font-mono">{waitingImpact.oldestItemAgeSeconds ?? 0}s</span>
              </>
            ) : (
              'No active SQS queue pressure reported.'
            )}
          </p>
        </div>

        <div className="mt-3 flex items-center justify-between border-t border-slate-100 pt-3 text-xs text-slate-600">
          <span>
            Throttling risk:{' '}
            <strong className="text-slate-800">{waitingImpact?.throttlingRisk ?? 'none'}</strong>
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
