import { useState, type FormEvent } from 'react';
import { KeyRound, ShieldCheck, X } from 'lucide-react';
import type { OperatorSessionSummary } from '../types';
import { beginCognitoLogin } from '../cognito-login';

interface SignInModalProps {
  readonly open: boolean;
  readonly session: OperatorSessionSummary;
  readonly cognitoDomain?: string;
  readonly cognitoRedirectUri?: string;
  readonly onClose: () => void;
  readonly onAuthenticated: (jwt: string) => void;
}

export function SignInModal({
  open,
  session,
  cognitoDomain,
  cognitoRedirectUri,
  onClose,
  onAuthenticated,
}: SignInModalProps) {
  const [jwt, setJwt] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  if (!open) return null;

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmed = jwt.trim();
    if (!trimmed) {
      setError('Paste a verified Cognito MFA Bearer JWT.');
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch('/api/session', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${trimmed}`,
        },
      });
      const payload = (await res.json()) as {
        signedIn?: boolean;
        mfaAssured?: boolean;
        error?: string;
        diagnostic?: { reasonCode?: string; tokenUse?: string; claimNames?: readonly string[] };
      };
      if (!res.ok || payload.error || !payload.signedIn || !payload.mfaAssured) {
        const base = payload.error ?? 'Token rejected or missing MFA assurance.';
        const diag = payload.diagnostic;
        if (diag?.reasonCode) {
          const claims =
            Array.isArray(diag.claimNames) && diag.claimNames.length > 0
              ? diag.claimNames.join(', ')
              : 'none';
          setError(`${base} [reason=${diag.reasonCode}, token_use=${diag.tokenUse ?? 'absent'}, claims=${claims}]`);
        } else {
          setError(base);
        }
        return;
      }
      onAuthenticated(trimmed);
      setJwt('');
      onClose();
    } catch {
      setError('Network error verifying session JWT.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/35 p-4 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="signin-heading"
    >
      <div className="w-full max-w-lg rounded-xl border border-slate-200 bg-white shadow-xl">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
          <div className="flex items-center gap-2">
            <KeyRound className="h-4.5 w-4.5 text-slate-700" />
            <h2 id="signin-heading" className="text-base font-bold text-slate-900">
              Operator Sign-In (Cognito MFA)
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-500 transition hover:bg-slate-100 hover:text-slate-700"
            aria-label="Close sign-in modal"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4 p-5">
          {cognitoDomain && (
            <div className="rounded-lg border border-sky-200 bg-sky-50 p-3 text-xs text-sky-900">
              <div className="font-semibold">Cognito Managed Login (MFA Required)</div>
              <p className="mt-0.5 text-sky-800">
                Authenticate directly via the configured Cognito Hosted UI domain to obtain a short-lived MFA token.
              </p>
              <button
                type="button"
                onClick={() => void beginCognitoLogin({
                  domain: cognitoDomain, clientId: session.audience,
                  redirectUri: cognitoRedirectUri ?? `${window.location.origin}/`,
                }).catch(() => setError('Could not start Cognito sign-in.'))}
                className="mt-2 inline-flex items-center rounded-lg bg-sky-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-800"
              >
                Open Cognito Hosted UI Sign-In
              </button>
            </div>
          )}

          <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-slate-600">
            <div>
              Issuer: <code className="font-mono text-slate-800">{session.issuer}</code>
            </div>
            <div className="mt-1">
              Audience: <code className="font-mono text-slate-800">{session.audience}</code>
            </div>
          </div>

          <div>
            <label htmlFor="operator-jwt" className="block text-xs font-semibold text-slate-700">
              Cognito MFA Bearer JWT (stored in memory only)
            </label>
            <textarea
              id="operator-jwt"
              rows={3}
              value={jwt}
              onChange={(e) => setJwt(e.target.value)}
              placeholder="eyJhbGciOi..."
              className="mt-1.5 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900"
            />
          </div>

          {error && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs font-medium text-red-700">
              {error}
            </div>
          )}

          <div className="flex items-center justify-between pt-2">
            <span className="inline-flex items-center gap-1 text-xs text-slate-500">
              <ShieldCheck className="h-3.5 w-3.5 text-emerald-600" />
              Never exposes Step Functions callback tokens
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
              >
                {submitting ? 'Verifying…' : 'Verify & Sign In'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
