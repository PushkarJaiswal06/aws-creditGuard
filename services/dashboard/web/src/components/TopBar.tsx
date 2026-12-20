import { KeyRound, Lock, LogOut, ShieldCheck, SlidersHorizontal, Sparkles } from 'lucide-react';
import type { DashboardState } from '../types';
import { maskActorId } from '../utils';

interface TopBarProps {
  readonly state: DashboardState;
  readonly onOpenSettings: () => void;
  readonly onOpenSignIn: () => void;
  readonly onSignOut: () => void;
}

export function TopBar({ state, onOpenSettings, onOpenSignIn, onSignOut }: TopBarProps) {
  const isLive = state.provenance === 'aws-live';

  return (
    <header className="sticky top-0 z-30 border-b border-slate-200 bg-white/95 backdrop-blur">
      <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex items-center gap-2">
            <span className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-slate-900 text-white shadow-xs">
              <ShieldCheck className="h-4.5 w-4.5 text-emerald-400" />
            </span>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-sm font-bold tracking-tight text-slate-900 sm:text-base">
                  Credit Guard
                </span>
                <span className="rounded-md border border-slate-200 bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] font-medium text-slate-600">
                  {state.onboarding.accountAlias} · {state.onboarding.region}
                </span>
              </div>
            </div>
          </div>

          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-semibold ${
              isLive
                ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                : 'border-amber-200 bg-amber-50 text-amber-800'
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${isLive ? 'bg-emerald-600' : 'bg-amber-600'}`}
            />
            {isLive ? 'LIVE-MEASURED' : 'SYNTHETIC REPLAY'}
          </span>

          <span
            className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-medium ${
              state.onboarding.mutationsEnabled
                ? 'border-red-200 bg-red-50 text-red-700'
                : 'border-amber-200 bg-amber-50 text-amber-800'
            }`}
          >
            <Lock className="h-3 w-3" />
            {state.onboarding.mutationsEnabled ? 'Mutations Armed' : 'Ask / Dry-Run Locked'}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {state.session.signedIn ? (
            <div className="flex items-center gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1.5 text-xs font-medium text-emerald-800">
                <Sparkles className="h-3.5 w-3.5 text-emerald-600" />
                <span className="font-mono" title="Signed-in operator (identifier masked)">
                  {maskActorId(state.session.actorId)}
                </span>
                <span className="hidden text-emerald-700 sm:inline">
                  · {state.session.mfaAssurance === 'pool-required-totp'
                    ? 'MFA: pool-required-totp'
                    : 'MFA: claim-amr'}
                </span>
              </span>
              <button
                type="button"
                onClick={onSignOut}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 shadow-2xs transition hover:bg-slate-50"
                title="Sign out of operator session"
              >
                <LogOut className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Sign Out</span>
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={onOpenSignIn}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-900 bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white shadow-2xs transition hover:bg-slate-800"
            >
              <KeyRound className="h-3.5 w-3.5" />
              Cognito MFA Sign-In
            </button>
          )}

          <button
            type="button"
            onClick={onOpenSettings}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 shadow-2xs transition hover:bg-slate-50"
          >
            <SlidersHorizontal className="h-3.5 w-3.5 text-slate-500" />
            Guardrails Settings
          </button>
        </div>
      </div>
    </header>
  );
}
