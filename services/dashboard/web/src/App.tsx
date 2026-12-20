import { useCallback, useEffect, useRef, useState } from 'react';
import { KeyRound, RefreshCw, ShieldCheck } from 'lucide-react';
import { BottomTabs } from './components/BottomTabs';
import { Ec2Panel } from './components/Ec2Panel';
import { BedrockPanel } from './components/BedrockPanel';
import { GuardrailsDrawer } from './components/GuardrailsDrawer';
import { HeroStrip } from './components/HeroStrip';
import { IncidentWorkspace } from './components/IncidentWorkspace';
import { SignInModal } from './components/SignInModal';
import { TopBar } from './components/TopBar';
import type { DashboardState, OperatorSessionSummary } from './types';
import { completeCognitoLogin, resetCognitoCallbackState } from './cognito-login';
import { INCIDENT_BUCKET_LABELS, formatHumanUtc, type IncidentBucket } from './utils';

interface SafeAuthDiagnosticPayload {
  readonly reasonCode?: string;
  readonly tokenUse?: string;
  readonly claimNames?: readonly string[];
}

function formatSessionFailure(payload: { error?: string; diagnostic?: SafeAuthDiagnosticPayload } | null): string {
  const base = payload?.error ?? 'Operator MFA session could not be verified';
  const diag = payload?.diagnostic;
  if (!diag?.reasonCode) return base;
  const claims = Array.isArray(diag.claimNames) && diag.claimNames.length > 0
    ? diag.claimNames.join(', ')
    : 'none';
  return `${base} [reason=${diag.reasonCode}, token_use=${diag.tokenUse ?? 'absent'}, claims=${claims}]`;
}

interface PublicConfig {
  readonly issuer: string;
  readonly audience: string;
  readonly accountAlias: string;
  readonly region: string;
  readonly provenance: 'aws-live' | 'synthetic-fixture';
  readonly simulatorLoopbackOnly: boolean;
  readonly cognitoDomain?: string;
  readonly cognitoRedirectUri?: string;
}

interface DiscoveredIncident {
  readonly incidentId: string;
  readonly revision: number;
  readonly resourceId: string;
  readonly status: string;
  readonly recordedAtUtc: string;
  readonly hasProposal: boolean;
  readonly bucket?: IncidentBucket;
}

const BUCKET_ORDER: readonly IncidentBucket[] = ['active', 'acted', 'declined', 'expired', 'info'];

export function App() {
  const [publicConfig, setPublicConfig] = useState<PublicConfig | null>(null);
  const [incidents, setIncidents] = useState<readonly DiscoveredIncident[]>([]);
  const [selectedIncidentId, setSelectedIncidentId] = useState<string>(
    () => new URLSearchParams(window.location.search).get('incidentId') ?? '',
  );
  const [state, setState] = useState<DashboardState | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [bearerToken, setBearerToken] = useState('');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [bucketFilter, setBucketFilter] = useState<IncidentBucket | 'all'>('all');
  const [signInOpen, setSignInOpen] = useState(false);
  const callbackAttemptedRef = useRef(false);

  const loadState = useCallback(async (tokenOverride?: string, incidentOverride?: string) => {
    let token = tokenOverride ?? bearerToken;
    try {
      const cfgRes = await fetch('/api/public-config');
      if (cfgRes.ok) {
        const config = (await cfgRes.json()) as PublicConfig;
        setPublicConfig(config);
        if (!token && config.cognitoDomain && !callbackAttemptedRef.current) {
          callbackAttemptedRef.current = true;
          const returnedToken = await completeCognitoLogin({
            domain: config.cognitoDomain, clientId: config.audience,
            redirectUri: config.cognitoRedirectUri ?? `${window.location.origin}/`,
          });
          if (returnedToken) {
            const sessionResponse = await fetch('/api/session', {
              method: 'POST', headers: { authorization: `Bearer ${returnedToken}` },
            });
            if (!sessionResponse.ok) {
              const payload = (await sessionResponse.json().catch(() => null)) as
                | { error?: string; diagnostic?: SafeAuthDiagnosticPayload }
                | null;
              throw new Error(formatSessionFailure(payload));
            }
            token = returnedToken;
            setBearerToken(returnedToken);
          }
        }
      }
      if (!token) {
        setState(null);
        setIncidents([]);
        return;
      }
      const listRes = await fetch('/api/incidents', {
        headers: { authorization: `Bearer ${token}` },
      });
      if (listRes.ok) {
        const listData = (await listRes.json()) as { incidents?: DiscoveredIncident[] };
        setIncidents(listData.incidents ?? []);
      }
      const incidentId = incidentOverride ?? selectedIncidentId;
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
      if (!incidentId && data.incident?.incidentId) {
        setSelectedIncidentId(data.incident.incidentId);
      }
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load Credit Guard dashboard state');
    } finally {
      setLoading(false);
    }
  }, [bearerToken, selectedIncidentId]);

  useEffect(() => {
    void loadState();
  }, [loadState]);

  async function handleSignOut() {
    const token = bearerToken;
    resetCognitoCallbackState();
    callbackAttemptedRef.current = false;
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
          cognitoDomain={publicConfig?.cognitoDomain}
          cognitoRedirectUri={publicConfig?.cognitoRedirectUri}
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
        {incidents.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-xs shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter incidents by where they stand now">
              <span className="mr-1 font-semibold text-slate-700">Incidents</span>
              {(['all', ...BUCKET_ORDER] as const).map((b) => {
                const count = b === 'all' ? incidents.length : incidents.filter((i) => (i.bucket ?? 'info') === b).length;
                if (b !== 'all' && count === 0) return null;
                const active = bucketFilter === b;
                return (
                  <button
                    key={b}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setBucketFilter(b)}
                    className={`rounded-full border px-2.5 py-0.5 font-semibold ${
                      active ? 'border-slate-900 bg-slate-900 text-white' : 'border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100'
                    }`}
                  >
                    {b === 'all' ? 'All' : INCIDENT_BUCKET_LABELS[b]} {count}
                  </button>
                );
              })}
            </div>
            <select
              id="incident-selector"
              aria-label="Incident"
              value={selectedIncidentId}
              onChange={(e) => {
                const nextId = e.target.value;
                setSelectedIncidentId(nextId);
                void loadState(undefined, nextId);
              }}
              className="max-w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
            >
              {incidents
                .filter((inc) => bucketFilter === 'all' || (inc.bucket ?? 'info') === bucketFilter || inc.incidentId === selectedIncidentId)
                .map((inc) => (
                  <option key={inc.incidentId} value={inc.incidentId}>
                    {inc.resourceId.replace(/^lambda:/, '')} · {formatHumanUtc(inc.recordedAtUtc)} ·{' '}
                    {INCIDENT_BUCKET_LABELS[inc.bucket ?? 'info']}
                  </option>
                ))}
            </select>
          </div>
        )}
        <HeroStrip state={state} onConfigureGuardrails={() => setSettingsOpen(true)} />

        <IncidentWorkspace
          state={state}
          bearerToken={bearerToken}
          onOpenSignIn={() => setSignInOpen(true)}
          onDecisionSubmitted={() => {
            void loadState();
          }}
        />

        <Ec2Panel bearerToken={bearerToken} onOpenSignIn={() => setSignInOpen(true)} />
        <BedrockPanel bearerToken={bearerToken} />

        <BottomTabs state={state} bearerToken={bearerToken} />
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
        cognitoDomain={publicConfig?.cognitoDomain}
        cognitoRedirectUri={publicConfig?.cognitoRedirectUri}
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
