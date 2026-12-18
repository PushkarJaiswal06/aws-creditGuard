import { useCallback, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { BottomTabs } from './components/BottomTabs';
import { GuardrailsDrawer } from './components/GuardrailsDrawer';
import { HeroStrip } from './components/HeroStrip';
import { IncidentWorkspace } from './components/IncidentWorkspace';
import { SignInModal } from './components/SignInModal';
import { TopBar } from './components/TopBar';
import type { DashboardState } from './types';

export function App() {
  const [state, setState] = useState<DashboardState | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [bearerToken, setBearerToken] = useState('');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [signInOpen, setSignInOpen] = useState(false);

  const loadState = useCallback(async () => {
    try {
      const res = await fetch('/api/state');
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
  }, []);

  useEffect(() => {
    void loadState();
  }, [loadState]);

  async function handleSignOut() {
    setBearerToken('');
    try {
      await fetch('/api/session/sign-out', { method: 'POST' });
    } finally {
      await loadState();
    }
  }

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

  if (error || !state) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 p-6">
        <div className="max-w-md rounded-xl border border-red-200 bg-white p-6 text-center shadow-xs">
          <h1 className="text-base font-bold text-slate-900">Dashboard API Unavailable</h1>
          <p className="mt-1.5 text-sm text-slate-600">{error ?? 'No state returned.'}</p>
          <button
            type="button"
            onClick={() => void loadState()}
            className="mt-4 rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800"
          >
            Retry Connection
          </button>
        </div>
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
          void loadState();
        }}
      />
    </div>
  );
}
export default App;
