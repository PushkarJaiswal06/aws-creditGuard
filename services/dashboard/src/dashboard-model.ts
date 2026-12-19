import type {
  Evidence,
  Forecast,
  Incident,
  IncidentRevisionRecord,
  MfaAssurance,
  Proposal,
  UndoRequest,
} from '@credit-guard/contracts';

export interface OperatorSessionSummary {
  readonly signedIn: boolean;
  readonly actorId: string | null;
  readonly issuer: string;
  readonly audience: string;
  readonly mfaAssured: boolean;
  readonly mfaAssurance?: MfaAssurance | null;
  readonly roles: readonly string[];
  readonly expiresAtUtc: string | null;
}

export interface OnboardingProfile {
  readonly accountAlias: string;
  readonly region: string;
  readonly monitoredRegions?: readonly string[];
  readonly accountMode: 'free' | 'paid';
  readonly monthlyBudgetUsd: number | null;
  readonly creditRemainingUsd: number | null;
  readonly creditGrantTotalUsd?: number | null;
  readonly creditExpiresAtUtc: string | null;
  readonly protectionStatus: 'opted-in' | 'protected' | 'unmanaged';
  readonly protectedWindowSummary: string;
  readonly notificationContact?: string;
  readonly mutationsEnabled: boolean;
}

export interface DashboardNotification {
  readonly id: string;
  readonly severity: 'info' | 'warning' | 'critical';
  readonly message: string;
  readonly recordedAtUtc: string;
}

export interface ProtectedWorkloadSummary {
  readonly resourceId: string;
  readonly displayName: string;
  readonly windowLabel: string;
  readonly protectionStatus: 'protected' | 'opted-in' | 'unmanaged';
  readonly policyDecision: string;
  readonly lastOutcome: string;
  readonly reservedBudgetUsd?: string;
  readonly observedHourlyCostUsd?: string;
  readonly unchangedStateConfirmed: boolean;
}

export interface InvestigationSummary {
  readonly source: 'deterministic' | 'strands';
  readonly fallbackReason: string | null;
  readonly summary: string;
  readonly citedEvidenceIds: readonly string[];
}

export interface AuditHistoryEntry {
  readonly sequence: number;
  readonly phase: string;
  readonly outcome: string;
  readonly reason: string;
  readonly recordedAtUtc: string;
  readonly actorOrPolicyRef?: string;
  readonly proposalDigest?: string;
  readonly previousDigest?: string;
  readonly entryDigest?: string;
}

export interface EarnedAutonomySummary {
  readonly cleanApprovals: number;
  readonly requiredApprovals: number;
  readonly standingPolicyEligible: boolean;
}

export type ProposalLifecycleStatus =
  | 'pending'
  | 'approval-delivery-pending'
  | 'approval-dispatched'
  | 'verified-applied'
  | 'action-failed'
  | 'action-held'
  | 'declined'
  | 'undo-delivery-pending'
  | 'undo-dispatched'
  | 'undo-verified'
  | 'undo-conflict';

export interface DashboardState {
  readonly provenance: 'aws-live' | 'synthetic-fixture';
  readonly executionId?: string;
  readonly session: OperatorSessionSummary;
  readonly onboarding: OnboardingProfile;
  readonly incident: Incident | null;
  readonly investigation?: InvestigationSummary | null;
  readonly protectedWorkloads?: readonly ProtectedWorkloadSummary[];
  readonly revisions?: readonly IncidentRevisionRecord[];
  readonly auditHistory?: readonly AuditHistoryEntry[];
  readonly policies?: readonly {
    readonly policyId: string;
    readonly policyVersion: string;
    readonly status: 'active' | 'revoked' | 'expired';
    readonly summary: string;
  }[];
  readonly cedarPolicyText?: string;
  readonly earnedAutonomy?: EarnedAutonomySummary;
  readonly evidence: readonly Evidence[];
  readonly proposal: Proposal | null;
  readonly proposalStatus?: ProposalLifecycleStatus;
  readonly undoRequest?: UndoRequest | null;
  readonly forecast: Forecast | null;
  readonly freeForecast?: Forecast | null;
  readonly paidForecast?: Forecast | null;
  readonly notifications: readonly DashboardNotification[];
}

export function createInitialDashboardState(params: {
  readonly accountAlias: string;
  readonly region: string;
  readonly issuer: string;
  readonly audience: string;
  readonly provenance?: 'aws-live' | 'synthetic-fixture';
}): DashboardState {
  return {
    provenance: params.provenance ?? 'aws-live',
    session: {
      signedIn: false,
      actorId: null,
      issuer: params.issuer,
      audience: params.audience,
      mfaAssured: false,
      roles: [],
      expiresAtUtc: null,
    },
    onboarding: {
      accountAlias: params.accountAlias,
      region: params.region,
      monitoredRegions: [params.region],
      accountMode: 'free',
      monthlyBudgetUsd: null,
      creditRemainingUsd: null,
      creditGrantTotalUsd: null,
      creditExpiresAtUtc: null,
      protectionStatus: 'opted-in',
      protectedWindowSummary: 'No protected windows configured',
      notificationContact: '',
      mutationsEnabled: false,
    },
    incident: null,
    evidence: [],
    proposal: null,
    forecast: null,
    notifications: [],
  };
}

export function updateOnboardingProfile(
  state: DashboardState,
  patch: Partial<OnboardingProfile>,
): DashboardState {
  return {
    ...state,
    onboarding: {
      ...state.onboarding,
      ...patch,
      // Safety default: never enable mutations from UI onboarding alone
      mutationsEnabled: false,
    },
  };
}

export function signInOperatorSession(
  state: DashboardState,
  session: Omit<OperatorSessionSummary, 'signedIn'>,
): DashboardState {
  return {
    ...state,
    session: {
      ...session,
      signedIn: Boolean(session.actorId && session.mfaAssured),
    },
  };
}

/**
 * Builds the browser -> API Gateway HTTP API `/v1/approvals` payload.
 * Never embeds Step Functions `taskToken` or client-asserted `sessionClaims`.
 */
export function buildBrowserApprovalHttpRequest(params: {
  readonly action: 'approve' | 'decline' | 'undo';
  readonly executionId: string;
  readonly bearerToken: string;
  readonly proposal?: Proposal;
  readonly undoRequest?: UndoRequest;
}): {
  readonly method: 'POST';
  readonly path: '/v1/approvals';
  readonly headers: {
    readonly authorization: string;
    readonly 'content-type': 'application/json';
  };
  readonly body: string;
} {
  if (!params.bearerToken.trim()) {
    throw new Error('Operator bearer token is required for authenticated /v1/approvals requests');
  }
  const payload =
    params.action === 'undo'
      ? {
          action: 'undo',
          executionId: params.executionId,
          undoRequest: params.undoRequest,
        }
      : {
          action: params.action,
          executionId: params.executionId,
          proposal: params.proposal,
        };
  return {
    method: 'POST',
    path: '/v1/approvals',
    headers: {
      authorization: `Bearer ${params.bearerToken.trim()}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(payload),
  };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Renders an accessible, mobile-responsive, keyboard-navigable HTML dashboard
 * with explicit provenance, Free/Paid runway, evidence coverage, protected windows,
 * dry-run action preview, and operator approval/decline/undo controls.
 */
export function renderDashboardHtml(state: DashboardState): string {
  const provenanceLabel =
    state.provenance === 'synthetic-fixture' ? 'Synthetic Fixture Replay' : 'Live AWS Telemetry';
  const modeLabel = state.onboarding.accountMode === 'free' ? 'Free Plan' : 'Paid Plan';
  const forecastSummary = state.forecast
    ? state.forecast.accountMode === 'free'
      ? `Free runway bounded by ${state.forecast.freeRunway?.effectiveRunwayEndUtc ?? state.onboarding.creditExpiresAtUtc ?? 'unknown'}`
      : `Paid exposure net cash $${state.forecast.paidExposure?.projectedNetCashExposureUsd.displayUsd ?? '0.00'}`
    : `${modeLabel} · Credit ${state.onboarding.creditRemainingUsd !== null ? `$${state.onboarding.creditRemainingUsd.toFixed(2)}` : 'unknown'} (expires ${state.onboarding.creditExpiresAtUtc ?? 'unknown'})`;

  const evidenceRows = state.evidence
    .map(
      (ev) =>
        `<li><strong>${escapeHtml(ev.kind)}</strong>: ${escapeHtml(String(ev.measuredValue))} ${escapeHtml(ev.unit)} · freshness <code>${escapeHtml(ev.freshness.status)}</code></li>`,
    )
    .join('\n');

  const notifRows = state.notifications
    .map(
      (n) =>
        `<li data-severity="${escapeHtml(n.severity)}"><strong>[${escapeHtml(n.severity.toUpperCase())}]</strong> ${escapeHtml(n.message)} <time datetime="${escapeHtml(n.recordedAtUtc)}">${escapeHtml(n.recordedAtUtc)}</time></li>`,
    )
    .join('\n');

  const timelineRows = (state.revisions ?? [])
    .map(
      (rev) =>
        `<li><strong>Rev ${rev.revision}</strong> (${escapeHtml(rev.provenance)}) · <code>${escapeHtml(rev.status)}</code> · <time datetime="${escapeHtml(rev.recordedAtUtc)}">${escapeHtml(rev.recordedAtUtc)}</time></li>`,
    )
    .join('\n');

  const policyRows = (state.policies ?? [])
    .map(
      (p) =>
        `<li><strong>${escapeHtml(p.policyId)}</strong> (<code>${escapeHtml(p.policyVersion)}</code>) · <span>${escapeHtml(p.status)}</span> — ${escapeHtml(p.summary)}</li>`,
    )
    .join('\n');

  const auditRows = (state.auditHistory ?? [])
    .map(
      (a) =>
        `<li><strong>#${a.sequence}</strong> [${escapeHtml(a.phase)}] <code>${escapeHtml(a.outcome)}</code> — ${escapeHtml(a.reason)} <time datetime="${escapeHtml(a.recordedAtUtc)}">${escapeHtml(a.recordedAtUtc)}</time></li>`,
    )
    .join('\n');

  const canAct = state.session.signedIn && state.session.mfaAssured && state.proposal !== null;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Credit Guard · Operator Console</title>
  <style>
    :root { color-scheme: dark light; --bg: #0f172a; --card: #1e293b; --fg: #f8fafc; --muted: #94a3b8; --accent: #38bdf8; --warn: #f59e0b; --danger: #ef4444; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--fg); line-height: 1.5; }
    header, main { max-width: 1120px; margin: 0 auto; padding: 1rem; }
    .skip-link { position: absolute; left: -9999px; }
    .skip-link:focus { position: static; padding: 0.5rem; background: var(--accent); color: #000; }
    :focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
    .grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1rem; }
    .card { background: var(--card); border-radius: 10px; padding: 1rem; border: 1px solid #334155; }
    .badge { display: inline-block; padding: 0.2rem 0.5rem; border-radius: 6px; font-size: 0.8rem; background: #0284c7; color: #fff; }
    label { display: block; margin-top: 0.6rem; font-size: 0.9rem; color: var(--muted); }
    input, select, button { width: 100%; padding: 0.55rem 0.75rem; margin-top: 0.25rem; border-radius: 6px; border: 1px solid #475569; background: #0f172a; color: var(--fg); font-size: 1rem; }
    .actions { display: flex; gap: 0.5rem; flex-wrap: wrap; margin-top: 0.75rem; }
    .actions button { flex: 1 1 120px; cursor: pointer; font-weight: 600; }
    button.approve { background: #0369a1; border-color: #38bdf8; }
    button.decline { background: #7f1d1d; border-color: #ef4444; }
    button.undo { background: #78350f; border-color: #f59e0b; }
    button:disabled { opacity: 0.45; cursor: not-allowed; }
    @media (max-width: 720px) {
      .grid { grid-template-columns: 1fr; }
      header, main { padding: 0.75rem; max-width: 100%; overflow-x: hidden; }
      .card { min-width: 0; }
    }
  </style>
</head>
<body>
  <a class="skip-link" href="#main-content">Skip to main content</a>
  <header>
    <h1>Credit Guard · Cost Response Console</h1>
    <p>
      <span class="badge">${escapeHtml(provenanceLabel)}</span>
      <span class="badge">Account: ${escapeHtml(state.onboarding.accountAlias)} (${escapeHtml(state.onboarding.region)})</span>
      <span class="badge">${state.onboarding.mutationsEnabled ? 'Mutations Armed' : 'Mutations Disabled (Ask / Dry-Run)'}</span>
    </p>
  </header>
  <main id="main-content" class="grid">
    <section class="card" aria-labelledby="auth-heading">
      <h2 id="auth-heading">Operator Sign-In (Cognito MFA)</h2>
      <p role="status" aria-live="polite">
        ${state.session.signedIn ? `Signed in as <strong>${escapeHtml(state.session.actorId ?? '')}</strong> (MFA verified)` : 'Not signed in · Actions disabled until MFA sign-in'}
      </p>
      <p><small>Issuer: <code>${escapeHtml(state.session.issuer)}</code> · Audience: <code>${escapeHtml(state.session.audience)}</code></small></p>
    </section>

    <section class="card" aria-labelledby="onboarding-heading">
      <h2 id="onboarding-heading">Onboarding &amp; Budget Guardrails</h2>
      <form id="onboarding-form" aria-label="Account onboarding and budget configuration">
        <label for="account-mode">Account Mode</label>
        <select id="account-mode" name="accountMode">
          <option value="free" ${state.onboarding.accountMode === 'free' ? 'selected' : ''}>Free Plan (Credit Runway)</option>
          <option value="paid" ${state.onboarding.accountMode === 'paid' ? 'selected' : ''}>Paid Plan (Monthly Budget)</option>
        </select>
        <label for="monthly-budget">Monthly Budget (USD)</label>
        <input id="monthly-budget" name="monthlyBudgetUsd" type="number" min="0" step="1" value="${escapeHtml(state.onboarding.monthlyBudgetUsd !== null ? String(state.onboarding.monthlyBudgetUsd) : '')}" />
        <label for="protection-status">Workload Protection Status</label>
        <select id="protection-status" name="protectionStatus">
          <option value="opted-in" ${state.onboarding.protectionStatus === 'opted-in' ? 'selected' : ''}>Opted-In (Ask Before Cap)</option>
          <option value="protected" ${state.onboarding.protectionStatus === 'protected' ? 'selected' : ''}>Protected (Never Cap)</option>
        </select>
        <label for="monitored-regions">Monitored Regions</label>
        <input id="monitored-regions" name="monitoredRegions" type="text" value="${escapeHtml((state.onboarding.monitoredRegions ?? [state.onboarding.region]).join(', '))}" />
        <label for="notification-contact">Notification Contact</label>
        <input id="notification-contact" name="notificationContact" type="email" value="${escapeHtml(state.onboarding.notificationContact ?? '')}" />
        <button type="submit" style="margin-top: 0.75rem;">Save Onboarding Guardrails</button>
      </form>
      <p><strong>Protected Windows:</strong> ${escapeHtml(state.onboarding.protectedWindowSummary)}</p>
    </section>

    <section class="card" aria-labelledby="funding-heading">
      <h2 id="funding-heading">Funding Runway &amp; Evidence Coverage</h2>
      <p>${escapeHtml(forecastSummary)}</p>
      <ul>${evidenceRows || '<li>No scoped evidence collected yet.</li>'}</ul>
    </section>

    <section class="card" aria-labelledby="action-heading">
      <h2 id="action-heading">Action Preview &amp; Approval</h2>
      ${
        state.proposal
          ? `<p>Proposal <code>${escapeHtml(state.proposal.proposalId)}</code> · Action: <strong>${escapeHtml(state.proposal.action)}</strong> (Dry-run: ${String(state.proposal.dryRun)})</p>
             <p>Waiting work impact: <strong>${escapeHtml(state.proposal.waitingWorkImpact.backlogTrend)}</strong> · Est. avoidable: $${escapeHtml(state.proposal.expectedEffects.estimatedAvoidableCostUsd.displayUsd)}</p>`
          : '<p>No active cap proposal.</p>'
      }
      <div class="actions" role="group" aria-label="Proposal response actions">
        <button id="btn-approve" type="button" class="approve" ${canAct ? '' : 'disabled'} aria-label="Approve proposal">Approve (Alt+A)</button>
        <button id="btn-decline" type="button" class="decline" ${canAct ? '' : 'disabled'} aria-label="Decline proposal">Decline (Alt+D)</button>
        <button id="btn-undo" type="button" class="undo" ${state.session.signedIn ? '' : 'disabled'} aria-label="Request explicit undo">Explicit Undo (Alt+U)</button>
      </div>
    </section>

    <section class="card" aria-labelledby="policies-heading">
      <h2 id="policies-heading">Cedar &amp; Standing Policies</h2>
      <ul>${policyRows || '<li>Default Cedar Ask/Dry-Run policy active.</li>'}</ul>
    </section>

    <section class="card" aria-labelledby="timeline-heading">
      <h2 id="timeline-heading">Incident Timeline &amp; Revisions</h2>
      <ul>${timelineRows || '<li>No durable incident revisions recorded yet.</li>'}</ul>
    </section>

    <section class="card" aria-labelledby="audit-heading">
      <h2 id="audit-heading">Verification &amp; Audit History</h2>
      <ul>${auditRows || '<li>No audit entries recorded yet.</li>'}</ul>
    </section>

    <section class="card" aria-labelledby="notifications-heading" style="grid-column: 1 / -1;">
      <h2 id="notifications-heading">Notifications &amp; Audit Feed</h2>
      <ul aria-live="polite">${notifRows || '<li>No notifications recorded.</li>'}</ul>
    </section>
  </main>
  <script>
    (function () {
      var tokenInput = document.getElementById('operator-jwt');
      var onboardingForm = document.getElementById('onboarding-form');
      if (onboardingForm) {
        onboardingForm.addEventListener('submit', function (e) {
          e.preventDefault();
          var data = {
            accountMode: document.getElementById('account-mode').value,
            monthlyBudgetUsd: Number(document.getElementById('monthly-budget').value || 0),
            protectionStatus: document.getElementById('protection-status').value
          };
          fetch('/api/onboarding', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(data)
          }).then(function () { window.location.reload(); });
        });
      }
      function sendDecision(action) {
        var jwt = tokenInput ? tokenInput.value : '';
        fetch('/v1/approvals', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'authorization': 'Bearer ' + jwt },
          body: JSON.stringify({ action: action, executionId: window.__cgExecutionId || 'exec-ui' })
        });
      }
      var btnA = document.getElementById('btn-approve');
      var btnD = document.getElementById('btn-decline');
      var btnU = document.getElementById('btn-undo');
      if (btnA) btnA.addEventListener('click', function () { sendDecision('approve'); });
      if (btnD) btnD.addEventListener('click', function () { sendDecision('decline'); });
      if (btnU) btnU.addEventListener('click', function () { sendDecision('undo'); });
      document.addEventListener('keydown', function (e) {
        if (!e.altKey) return;
        if (e.key.toLowerCase() === 'a') sendDecision('approve');
        if (e.key.toLowerCase() === 'd') sendDecision('decline');
        if (e.key.toLowerCase() === 'u') sendDecision('undo');
      });
    })();
  </script>
</body>
</html>`;
}
