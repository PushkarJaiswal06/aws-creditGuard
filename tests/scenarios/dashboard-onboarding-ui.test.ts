import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  buildBrowserApprovalHttpRequest,
  buildDemoDashboardServer,
  createDashboardHttpServer,
  createInitialDashboardState,
  renderDashboardHtml,
  signInOperatorSession,
  updateOnboardingProfile,
} from '../../services/dashboard/src/index.js';
import {
  runLocalReplay,
  WINTER_FEST_ACCOUNT,
  WINTER_FEST_REGION,
} from '@credit-guard/estimator';

describe('FR-01/02/08/12/13/17/25 Operator dashboard, onboarding, accessibility, and mobile layout', () => {
  it('supports onboarding Free/Paid guardrails, MFA sign-in, safe /v1/approvals payloads, and accessible responsive HTML', () => {
    const fullReplay = runLocalReplay();
    const replay = fullReplay.run2PostRehearsal;
    let state = createInitialDashboardState({
      accountAlias: WINTER_FEST_ACCOUNT,
      region: WINTER_FEST_REGION,
      issuer: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_example',
      audience: 'client-123',
      provenance: 'synthetic-fixture',
    });

    // Unauthenticated state disables approve/decline/undo buttons
    const loggedOutHtml = renderDashboardHtml({
      ...state,
      incident: replay.incident,
      evidence: replay.evidence,
      proposal: replay.proposal,
      forecast: fullReplay.freeRunwayDepletionEarlier,
    });
    expect(loggedOutHtml).toContain('Not signed in');
    expect(loggedOutHtml).toContain('disabled');
    expect(loggedOutHtml).toContain('Synthetic Fixture Replay');
    expect(loggedOutHtml).toContain('Mutations Disabled (Ask / Dry-Run)');

    // Update onboarding to Paid mode (UI cannot arm mutations)
    state = updateOnboardingProfile(state, {
      accountMode: 'paid',
      monthlyBudgetUsd: 250,
      creditRemainingUsd: 0,
      creditExpiresAtUtc: null,
      mutationsEnabled: true, // forced false by updateOnboardingProfile
    });
    expect(state.onboarding.mutationsEnabled).toBe(false);

    // Sign in with Cognito MFA
    state = signInOperatorSession(state, {
      actorId: 'operator-winter-fest',
      issuer: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_example',
      audience: 'client-123',
      mfaAssured: true,
      roles: ['credit-guard:approver', 'credit-guard:undo-operator'],
      expiresAtUtc: '2026-12-19T02:00:00Z',
    });

    const signedInHtml = renderDashboardHtml({
      ...state,
      incident: replay.incident,
      evidence: replay.evidence,
      proposal: replay.proposal,
      forecast: fullReplay.paidZeroCreditBaseline,
      notifications: [
        {
          id: 'notif-1',
          severity: 'warning',
          message: 'Rehearsal spike detected; dry-run cap preview ready.',
          recordedAtUtc: '2026-12-18T22:16:00Z',
        },
      ],
    });

    // Verify accessibility, keyboard navigation, and mobile responsiveness
    expect(signedInHtml).toContain('Skip to main content');
    expect(signedInHtml).toContain(':focus-visible');
    expect(signedInHtml).toContain('@media (max-width: 720px)');
    expect(signedInHtml).toContain('overflow-x: hidden');
    expect(signedInHtml).toContain('aria-live="polite"');
    expect(signedInHtml).toContain('Cedar &amp; Standing Policies');
    expect(signedInHtml).toContain('Verification &amp; Audit History');
    expect(signedInHtml).toContain('Monitored Regions');
    expect(signedInHtml).toContain('Notification Contact');
    expect(signedInHtml).toContain('Save Onboarding Guardrails');
    expect(signedInHtml).toContain('id="btn-approve"');
    expect(signedInHtml).toContain('id="btn-decline"');
    expect(signedInHtml).toContain('id="btn-undo"');
    expect(signedInHtml).toContain('Approve (Alt+A)');
    expect(signedInHtml).toContain('Decline (Alt+D)');
    expect(signedInHtml).toContain('Explicit Undo (Alt+U)');
    expect(signedInHtml).not.toContain('taskToken');
    expect(signedInHtml).not.toContain('sessionClaims');

    // Verify browser /v1/approvals request omits taskToken and sessionClaims
    const req = buildBrowserApprovalHttpRequest({
      action: 'approve',
      executionId: 'exec-ui-1',
      bearerToken: 'eyJ.mock.jwt',
      proposal: replay.proposal!,
    });
    expect(req.method).toBe('POST');
    expect(req.path).toBe('/v1/approvals');
    expect(req.headers.authorization).toBe('Bearer eyJ.mock.jwt');
    expect(req.body).not.toContain('taskToken');
    expect(req.body).not.toContain('sessionClaims');
  });

  it('serves the authenticated HTTP dashboard app, persists onboarding, verifies Cognito MFA JWT, and forwards /v1/approvals', async () => {
    const fullReplay = runLocalReplay();
    const replay = fullReplay.run2PostRehearsal;
    const issuer = 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_example';
    const audience = 'client-123';
    const secret = 'test-dashboard-hs256-secret';
    const initialState = {
      ...createInitialDashboardState({
        accountAlias: WINTER_FEST_ACCOUNT,
        region: WINTER_FEST_REGION,
        issuer,
        audience,
        provenance: 'synthetic-fixture',
      }),
      incident: replay.incident,
      evidence: replay.evidence,
      proposal: replay.proposal,
      forecast: fullReplay.freeRunwayDepletionEarlier,
    };

    const headerB64 = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' }), 'utf8').toString('base64url');
    const payloadB64 = Buffer.from(
      JSON.stringify({
        iss: issuer,
        aud: audience,
        sub: 'operator-winter-fest',
        'cognito:groups': ['credit-guard:approver'],
        'cognito:amr': ['SOFTWARE_TOKEN_MFA'],
        auth_time: Math.floor(Date.parse('2026-12-18T22:24:00Z') / 1000),
        exp: Math.floor(Date.parse('2026-12-19T02:00:00Z') / 1000),
        jti: 'dash-jti-1',
      }),
      'utf8',
    ).toString('base64url');
    const sigB64 = createHmac('sha256', secret).update(`${headerB64}.${payloadB64}`).digest('base64url');
    const jwt = `${headerB64}.${payloadB64}.${sigB64}`;

    let forwardedAuthHeader: string | undefined;
    const { server, getState } = createDashboardHttpServer({
      initialState,
      authConfig: {
        expectedIssuer: issuer,
        expectedAudience: audience,
        hmacSha256Secret: secret,
        trustApiGatewayAuthorizer: false,
      },
      expectedAccountAlias: WINTER_FEST_ACCOUNT,
      expectedAwsAccountId: '111122223333',
      serviceClock: () => '2026-12-18T22:25:00Z',
      approvalHandler: async (ev) => {
        forwardedAuthHeader = ev.authorizationHeader;
        return { accepted: true, outcome: 'approved-consumed', callbackDelivered: true };
      },
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const port = (server.address() as AddressInfo).port;
      const base = `http://127.0.0.1:${port}`;

      const htmlRes = await fetch(`${base}/`);
      expect(htmlRes.status).toBe(200);
      expect(await htmlRes.text()).toContain('Incident Timeline &amp; Revisions');

      const unauthOnbRes = await fetch(`${base}/api/onboarding`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ accountMode: 'paid', monthlyBudgetUsd: 300 }),
      });
      expect(unauthOnbRes.status).toBe(401);
      expect(unauthOnbRes.headers.get('access-control-allow-origin')).toBeNull();

      const unauthStateRes = await fetch(`${base}/api/state`);
      expect(unauthStateRes.status).toBe(401);

      const onbRes = await fetch(`${base}/api/onboarding`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${jwt}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ accountMode: 'paid', monthlyBudgetUsd: 300 }),
      });
      expect(onbRes.status).toBe(200);
      expect(getState().onboarding.accountMode).toBe('free'); // base template unchanged

      const sessRes = await fetch(`${base}/api/session`, {
        method: 'POST',
        headers: { authorization: `Bearer ${jwt}` },
      });
      expect(sessRes.status).toBe(200);
      const authState = (await (
        await fetch(`${base}/api/state`, {
          headers: { authorization: `Bearer ${jwt}` },
        })
      ).json()) as {
        onboarding: { accountMode: string; mutationsEnabled: boolean };
        session: { signedIn: boolean; mfaAssured: boolean };
      };
      expect(authState.onboarding.accountMode).toBe('paid');
      expect(authState.onboarding.mutationsEnabled).toBe(false);
      expect(authState.session.signedIn).toBe(true);
      expect(authState.session.mfaAssured).toBe(true);

      const appRes = await fetch(`${base}/v1/approvals`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${jwt}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ action: 'approve', executionId: 'exec-dash-1', proposal: replay.proposal }),
      });
      expect(appRes.status).toBe(200);
      expect(forwardedAuthHeader).toBe(`Bearer ${jwt}`);
      expect(await appRes.json()).toMatchObject({ accepted: true });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('wires buildDemoDashboardServer to InMemoryDynamoDbResponseStore and S02 approvalEndpointHandler end-to-end', async () => {
    const ctx = await buildDemoDashboardServer();
    await new Promise<void>((resolve) => ctx.server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const port = (ctx.server.address() as AddressInfo).port;
      const base = `http://127.0.0.1:${port}`;

      const unauthStateRes = await fetch(`${base}/api/state`);
      expect(unauthStateRes.status).toBe(401);

      const headerB64 = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' }), 'utf8').toString('base64url');
      const payloadB64 = Buffer.from(
        JSON.stringify({
          iss: ctx.issuer,
          aud: ctx.audience,
          sub: 'operator-winter-fest',
          'cognito:groups': ['credit-guard:approver'],
          'cognito:amr': ['SOFTWARE_TOKEN_MFA'],
          auth_time: Math.floor(Date.parse('2026-12-18T22:24:00Z') / 1000),
          exp: Math.floor(Date.parse('2026-12-19T06:00:00Z') / 1000),
          jti: 'demo-cli-jti-1',
        }),
        'utf8',
      ).toString('base64url');
      const sigB64 = createHmac('sha256', ctx.hmacSha256Secret)
        .update(`${headerB64}.${payloadB64}`)
        .digest('base64url');
      const jwt = `${headerB64}.${payloadB64}.${sigB64}`;

      const stateRes = await fetch(`${base}/api/state`, {
        headers: { authorization: `Bearer ${jwt}` },
      });
      expect(stateRes.status).toBe(200);
      const stateText = await stateRes.text();
      expect(stateText).not.toContain('local-demo-private-callback-token');

      const proposal = ctx.getState().proposal!;
      const approveRes = await fetch(`${base}/v1/approvals`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${jwt}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          action: 'approve',
          executionId: ctx.executionId,
          proposal,
        }),
      });
      expect(approveRes.status).toBe(200);
      expect(await approveRes.json()).toMatchObject({
        accepted: true,
        callbackDelivered: true,
      });
      expect((await ctx.store.getApproval(proposal.proposalId))?.status).toBe('APPROVED_CONSUMED');
    } finally {
      await new Promise<void>((resolve) => ctx.server.close(() => resolve()));
    }
  });

  it('serves built React bundle assets safely, exposes enriched /api/state, and switches Free/Paid forecasts', async () => {
    const ctx = await buildDemoDashboardServer();
    await new Promise<void>((resolve) => ctx.server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const port = (ctx.server.address() as AddressInfo).port;
      const base = `http://127.0.0.1:${port}`;

      const indexRes = await fetch(`${base}/`);
      expect(indexRes.status).toBe(200);
      const indexHtml = await indexRes.text();
      expect(indexHtml).toContain('Incident Timeline &amp; Revisions');
      expect(indexHtml).toContain('<div id="root"></div>');

      const assetMatch = indexHtml.match(/\/assets\/[^"']+\.js/);
      expect(assetMatch).not.toBeNull();
      const assetRes = await fetch(`${base}${assetMatch![0]}`);
      expect(assetRes.status).toBe(200);
      expect(assetRes.headers.get('content-type')).toContain('application/javascript');

      const traversalRes = await fetch(`${base}/assets/../package.json`);
      expect(traversalRes.status).toBe(404);

      const headerB64 = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' }), 'utf8').toString('base64url');
      const payloadB64 = Buffer.from(
        JSON.stringify({
          iss: ctx.issuer,
          aud: ctx.audience,
          sub: 'operator-winter-fest',
          'cognito:groups': ['credit-guard:approver', 'credit-guard:undo-operator'],
          'cognito:amr': ['SOFTWARE_TOKEN_MFA'],
          auth_time: Math.floor(Date.parse('2026-12-18T22:24:00Z') / 1000),
          exp: Math.floor(Date.parse('2026-12-19T06:00:00Z') / 1000),
          jti: 'demo-approve-undo-jti',
        }),
        'utf8',
      ).toString('base64url');
      const sigB64 = createHmac('sha256', ctx.hmacSha256Secret)
        .update(`${headerB64}.${payloadB64}`)
        .digest('base64url');
      const jwt = `${headerB64}.${payloadB64}.${sigB64}`;

      const stateRes = await fetch(`${base}/api/dashboard-state`, {
        headers: { authorization: `Bearer ${jwt}` },
      });
      expect(stateRes.status).toBe(200);
      const stateJson = (await stateRes.json()) as {
        executionId?: string;
        protectedWorkloads?: {
          resourceId: string;
          lastOutcome: string;
          reservedBudgetUsd?: string;
        }[];
        cedarPolicyText?: string;
        auditHistory?: unknown[];
        revisions?: unknown[];
        investigation?: { source: string };
        forecast?: { accountMode: string };
        proposalStatus?: string;
      };
      expect(stateJson.executionId).toBe(ctx.executionId);
      expect(stateJson.protectedWorkloads?.[0]?.lastOutcome).toBe('denied-protected');
      expect(stateJson.cedarPolicyText).toContain('forbid-protected-status');
      expect((stateJson.auditHistory ?? []).length).toBeGreaterThanOrEqual(2);
      expect((stateJson.revisions ?? []).length).toBeGreaterThanOrEqual(2);
      expect(stateJson.investigation?.source).toBe('deterministic');
      expect(stateJson.forecast?.accountMode).toBe('free');
      expect(stateJson.proposalStatus).toBe('pending');

      await fetch(`${base}/api/onboarding`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${jwt}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ accountMode: 'paid', monthlyBudgetUsd: 250 }),
      });
      const paidState = (await (
        await fetch(`${base}/api/state`, {
          headers: { authorization: `Bearer ${jwt}` },
        })
      ).json()) as {
        forecast?: { accountMode: string };
        onboarding: { mutationsEnabled: boolean };
      };
      expect(paidState.forecast?.accountMode).toBe('paid');
      expect(paidState.onboarding.mutationsEnabled).toBe(false);

      // Verify truthful Approve transition via authenticated /v1/approvals:
      // callback delivery does NOT claim verified-applied, advance earnedAutonomy, or fabricate undo readiness
      const approveRes = await fetch(`${base}/v1/approvals`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${jwt}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          action: 'approve',
          executionId: ctx.executionId,
          proposal: ctx.getState().proposal,
        }),
      });
      expect(approveRes.status).toBe(200);
      expect(await approveRes.json()).toMatchObject({
        accepted: true,
        outcome: 'executed-verified',
        callbackDelivered: true,
      });

      const afterApproveState = (await (
        await fetch(`${base}/api/state`, {
          headers: { authorization: `Bearer ${jwt}` },
        })
      ).json()) as {
        proposalStatus?: string;
        undoRequest?: Record<string, unknown> | null;
        earnedAutonomy?: { cleanApprovals: number };
      };
      expect(afterApproveState.proposalStatus).toBe('approval-dispatched');
      expect(afterApproveState.undoRequest).toBeNull();
      expect(afterApproveState.earnedAutonomy?.cleanApprovals).toBe(0);
    } finally {
      await new Promise<void>((resolve) => ctx.server.close(() => resolve()));
    }
  });
});
