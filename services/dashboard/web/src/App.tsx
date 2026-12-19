import { useCallback, useEffect, useState } from 'react';
import { KeyRound, RefreshCw, ShieldCheck } from 'lucide-react';
import { BottomTabs } from './components/BottomTabs';
import { GuardrailsDrawer } from './components/GuardrailsDrawer';
import { HeroStrip } from './components/HeroStrip';
import { IncidentWorkspace } from './components/IncidentWorkspace';
import { SignInModal } from './components/SignInModal';
import { TopBar } from './components/TopBar';
import type { DashboardState, OperatorSessionSummary } from './types';

interface PublicConfig {
  readonly issuer: string;
  readonly audience: string;
  readonly accountAlias: string;
  readonly region: string;
  readonly provenance: 'aws-live' | 'synthetic-fixture';
  readonly simulatorLoopbackOnly: boolean;
}

export function App() {
  const [publicConfig, setPublicConfig] = useState<PublicConfig | null>(null);
  const [state, setState] = useState<DashboardState | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [bearerToken, setBearerToken] = useState('');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [signInOpen, setSignInOpen] = useState(false);

  const loadState = useCallback(async (tokenOverride?: string) => {
    const token = tokenOverride ?? bearerToken;
    try {
      const cfgRes = await fetch('/api/public-config');
      if (cfgRes.ok) {
        setPublicConfig((await cfgRes.json()) as PublicConfig);
      }
      if (!token) {
        setState(null);
        setError(null);
        return;
      }
      const incidentId = new URLSearchParams(window.location.search).get('incidentId');
      const stateUrl = incidentId
        ? `/api/state?incidentId=${encodeURIComponent(incidentId)}`
        : '/api/state';
      const res = await fetch(stateUrl, {
        headers: {
          authorization: `Bearer ${token}`,
        },
      });
      if (res.status === 401 || res.status === 403) {
        setState(null);
        setBearerToken('');
        setError('Session expired or unauthorized. Please sign in with Cognito MFA.');
        return;
      }
      if (!res.ok) {
        throw new Error(`Dashboard state request failed (${res.status})`);
      }
      const data = (await res.json()) as DashboardState;
      setState(data);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load Credit Guard dashboard state');
    } finally {
      setLoading(false);
    }
  }, [bearerToken]);

  useEffect(() => {
    void loadState();
  }, [loadState]);

  async function handleSignOut() {
    const token = bearerToken;
    setBearerToken('');
    setState(null);
    try {
      if (token) {
        await fetch('/api/session/sign-out', {
          method: 'POST',
          headers: { authorization: `Bearer ${token}` },
        });
      }
    } finally {
      setError(null);
    }
  }

  const unauthSession: OperatorSessionSummary = {
    signedIn: false,
    actorId: null,
    issuer: publicConfig?.issuer ?? 'unconfigured',
    audience: publicConfig?.audience ?? 'unconfigured',
    mfaAssured: false,
    roles: [],
    expiresAtUtc: null,
  };

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 p-6">
        <div className="flex items-center gap-2.5 rounded-xl border border-slate-200 bg-white px-5 py-3.5 text-sm font-medium text-slate-700 shadow-xs">
          <RefreshCw className="h-4 w-4 animate-spin text-slate-500" />
          Loading Credit Guard console…
        </div>
      </div>
    );
  }

  if (!bearerToken || !state) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 p-6">
        <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 text-center shadow-xs">
          <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-xl bg-slate-900 text-white">
            <ShieldCheck className="h-6 w-6 text-emerald-400" />
          </div>
          <h1 className="mt-3 text-lg font-bold text-slate-900">Credit Guard Operator Console</h1>
          <p className="mt-1.5 text-sm text-slate-600">
            Authentication required. Sign in with a verified Cognito MFA session to inspect telemetry, budgets, and proposals.
          </p>
          {publicConfig && (
            <p className="mt-2 font-mono text-[11px] text-slate-500">
              {publicConfig.accountAlias} · {publicConfig.region} · {publicConfig.provenance}
            </p>
          )}
          {error && (
            <p className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs font-medium text-red-700">
              {error}
            </p>
          )}
          <button
            type="button"
            onClick={() => setSignInOpen(true)}
            className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800"
          >
            <KeyRound className="h-3.5 w-3.5" />
            Sign In with Cognito MFA
          </button>
        </div>

        <SignInModal
          open={signInOpen}
          session={unauthSession}
          onClose={() => setSignInOpen(false)}
          onAuthenticated={(jwt) => {
            setBearerToken(jwt);
            void loadState(jwt);
          }}
        />
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded-lg focus:bg-slate-900 focus:px-3 focus:py-2 focus:text-xs focus:font-semibold focus:text-white"
      >
        Skip to main content
      </a>

      <TopBar
        state={state}
        onOpenSettings={() => setSettingsOpen(true)}
        onOpenSignIn={() => setSignInOpen(true)}
        onSignOut={() => void handleSignOut()}
      />

      <main id="main-content" className="mx-auto max-w-7xl space-y-5 px-4 py-6 sm:px-6">
        <HeroStrip state={state} />

        <IncidentWorkspace
          state={state}
          bearerToken={bearerToken}
          onOpenSignIn={() => setSignInOpen(true)}
          onDecisionSubmitted={() => {
            void loadState();
          }}
        />

        <BottomTabs state={state} />
      </main>

      <GuardrailsDrawer
        open={settingsOpen}
        onboarding={state.onboarding}
        bearerToken={bearerToken}
        onClose={() => setSettingsOpen(false)}
        onSaved={() => {
          void loadState();
        }}
      />

      <SignInModal
        open={signInOpen}
        session={state.session}
        onClose={() => setSignInOpen(false)}
        onAuthenticated={(jwt) => {
          setBearerToken(jwt);
          void loadState(jwt);
        }}
      />
    </div>
  );
}
export default App;
