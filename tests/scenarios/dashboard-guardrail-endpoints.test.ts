import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  createDashboardHttpServer,
  createInitialDashboardState,
} from '../../services/dashboard/src/index.js';

// FR-02 / FR-26 dashboard endpoints: authenticated, MFA-assured, fail closed.
const ISSUER = 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_ExamplePool';
const CLIENT_ID = 'exampleclient123';
const ACCOUNT_ALIAS = 'winter-fest-dev';
const AWS_ACCOUNT_ID = '111122223333';
const NOW = '2026-12-19T16:00:00Z';
const NOW_SEC = Math.floor(Date.parse(NOW) / 1000);

function fakeJwt(): string {
  const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  return `${enc({ alg: 'RS256', kid: 'k1' })}.${enc({ token_use: 'access' })}.sig`;
}

const claims = {
  iss: ISSUER,
  client_id: CLIENT_ID,
  token_use: 'access',
  sub: 'operator-sub-1',
  auth_time: NOW_SEC - 60,
  exp: NOW_SEC + 3600,
  jti: 'jti-1',
  amr: ['mfa'],
  'cognito:groups': ['credit-guard:approver'],
};

async function start(opts: {
  readonly guardCostProvider?: () => Promise<unknown>;
  readonly intentGuardrailHandler?: Parameters<typeof createDashboardHttpServer>[0]['intentGuardrailHandler'];
  readonly verified?: Record<string, unknown> | null;
}) {
  const ctx = createDashboardHttpServer({
    initialState: createInitialDashboardState({
      accountAlias: ACCOUNT_ALIAS,
      region: 'us-east-1',
      issuer: ISSUER,
      audience: CLIENT_ID,
      provenance: 'aws-live',
    }),
    authConfig: { expectedIssuer: ISSUER, expectedAudience: CLIENT_ID, trustApiGatewayAuthorizer: true },
    expectedAccountAlias: ACCOUNT_ALIAS,
    expectedAwsAccountId: AWS_ACCOUNT_ID,
    verifyBrowserToken: async () => {
      if (opts.verified === null) throw new Error('invalid signature');
      return opts.verified ?? claims;
    },
    serviceClock: () => NOW,
    approvalHandler: async () => ({ ok: true }),
    ...(opts.guardCostProvider ? { guardCostProvider: opts.guardCostProvider } : {}),
    ...(opts.intentGuardrailHandler ? { intentGuardrailHandler: opts.intentGuardrailHandler } : {}),
  });
  await new Promise<void>((r) => ctx.server.listen(0, '127.0.0.1', r));
  const { port } = ctx.server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((r) => ctx.server.close(() => r())),
  };
}

describe('Dashboard guard-cost and intent-guardrail endpoints', () => {
  it('rejects unauthenticated and forged-token requests before calling providers', async () => {
    let calls = 0;
    const srv = await start({
      verified: null,
      guardCostProvider: async () => {
        calls += 1;
        return {};
      },
      intentGuardrailHandler: async () => {
        calls += 1;
        return { accepted: true, reason: 'x', changes: [] };
      },
    });
    try {
      expect((await fetch(`${srv.url}/api/guard-cost`)).status).toBe(401);
      const forged = await fetch(`${srv.url}/api/intent-guardrails`, {
        method: 'POST',
        headers: { authorization: `Bearer ${fakeJwt()}`, 'content-type': 'application/json' },
        body: JSON.stringify({ markProtected: true }),
      });
      expect(forged.status).toBe(401);
      expect(calls).toBe(0);
    } finally {
      await srv.close();
    }
  });

  it('passes verified claims to the guardrail handler and maps refusal to 422', async () => {
    const seen: string[] = [];
    const srv = await start({
      intentGuardrailHandler: async ({ claims: c, change }) => {
        seen.push(c.subjectId);
        return 'markProtected' in change
          ? { accepted: true, reason: 'ok', changes: ['workload marked protected'] }
          : { accepted: false, reason: 'Only conservative edits are allowed', changes: [] };
      },
      guardCostProvider: async () => ({ knownTotalUsd: 0.001 }),
    });
    const post = (body: unknown) =>
      fetch(`${srv.url}/api/intent-guardrails`, {
        method: 'POST',
        headers: { authorization: `Bearer ${fakeJwt()}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    try {
      expect((await post({ markProtected: true })).status).toBe(200);
      const refused = await post({ protectionStatus: 'opted-in' });
      expect(refused.status).toBe(422);
      expect(seen).toEqual(['operator-sub-1', 'operator-sub-1']);
      const cost = await fetch(`${srv.url}/api/guard-cost`, {
        headers: { authorization: `Bearer ${fakeJwt()}` },
      });
      expect(await cost.json()).toEqual({ report: { knownTotalUsd: 0.001 } });
    } finally {
      await srv.close();
    }
  });

  it('fails closed when providers are not configured or throw', async () => {
    const srv = await start({
      guardCostProvider: async () => {
        throw new Error('AccessDenied arn:aws:iam::111122223333:user/x');
      },
    });
    try {
      const cost = await fetch(`${srv.url}/api/guard-cost`, { headers: { authorization: `Bearer ${fakeJwt()}` } });
      const body = await cost.text();
      expect(JSON.parse(body)).toEqual({ report: null, reason: 'guard-cost-unavailable' });
      expect(body).not.toContain('111122223333');
      const edit = await fetch(`${srv.url}/api/intent-guardrails`, {
        method: 'POST',
        headers: { authorization: `Bearer ${fakeJwt()}`, 'content-type': 'application/json' },
        body: '{"markProtected":true}',
      });
      expect(edit.status).toBe(501);
    } finally {
      await srv.close();
    }
  });
});
