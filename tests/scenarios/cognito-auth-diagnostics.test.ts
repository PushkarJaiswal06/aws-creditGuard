import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildDemoDashboardServer,
  createDashboardHttpServer,
  createInitialDashboardState,
  isAuthDiagnosticsEnabled,
} from '../../services/dashboard/src/index.js';

interface CognitoLoginModule {
  completeCognitoLogin(options: {
    domain: string;
    clientId: string;
    redirectUri: string;
  }): Promise<string | null>;
  resetCognitoCallbackState(): void;
}

// Keep the browser-only PKCE module out of Node's root tsconfig.typecheck graph;
// @credit-guard/dashboard-web typechecks it with DOM libs, and Vitest loads the real TS source.
const cognitoLoginPath = '../../services/dashboard/web/src/cognito-login.ts';
async function loadCognitoLoginModule(): Promise<CognitoLoginModule> {
  return (await import(/* @vite-ignore */ cognitoLoginPath)) as CognitoLoginModule;
}

const ISSUER = 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_ExamplePool';
const CLIENT_ID = 'exampleclient123';
const ACCOUNT_ALIAS = 'winter-fest-dev';
const AWS_ACCOUNT_ID = '111122223333';
const REGION = 'us-east-1';

function fakeJwt(payload: Record<string, unknown>, sig = 'SENTINEL_SIG_SECRET'): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'k1' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.${sig}`;
}

async function startServer(opts: {
  readonly devDiagnostics?: boolean;
  readonly verifyBrowserToken: (token: string) => Promise<Record<string, unknown>>;
  readonly serviceClock?: () => string;
}) {
  const initialState = createInitialDashboardState({
    accountAlias: ACCOUNT_ALIAS,
    region: REGION,
    issuer: ISSUER,
    audience: CLIENT_ID,
    provenance: 'aws-live',
  });
  const ctx = createDashboardHttpServer({
    initialState,
    authConfig: {
      expectedIssuer: ISSUER,
      expectedAudience: CLIENT_ID,
      trustApiGatewayAuthorizer: true,
    },
    expectedAccountAlias: ACCOUNT_ALIAS,
    expectedAwsAccountId: AWS_ACCOUNT_ID,
    devDiagnostics: opts.devDiagnostics,
    verifyBrowserToken: opts.verifyBrowserToken,
    serviceClock: opts.serviceClock ?? (() => '2026-12-19T16:00:00Z'),
    approvalHandler: async () => ({ ok: true }),
  });
  await new Promise<void>((resolve) => ctx.server.listen(0, '127.0.0.1', resolve));
  const addr = ctx.server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve, reject) => ctx.server.close((e) => (e ? reject(e) : resolve()))),
  };
}

describe('Cognito auth diagnostics (dev-only) and single-use PKCE callback', () => {
  const origEnv = { ...process.env };

  afterEach(async () => {
    process.env = { ...origEnv };
    const { resetCognitoCallbackState } = await loadCognitoLoginModule();
    resetCognitoCallbackState();
    vi.restoreAllMocks();
  });

  it('hard-disables diagnostics by default, in Lambda, and when NODE_ENV=production', () => {
    expect(isAuthDiagnosticsEnabled(undefined)).toBe(false);
    expect(isAuthDiagnosticsEnabled(false)).toBe(false);
    delete process.env['AWS_LAMBDA_FUNCTION_NAME'];
    process.env['NODE_ENV'] = 'development';
    expect(isAuthDiagnosticsEnabled(true)).toBe(true);

    process.env['AWS_LAMBDA_FUNCTION_NAME'] = 'credit-guard-approval-endpoint';
    expect(isAuthDiagnosticsEnabled(true)).toBe(false);

    delete process.env['AWS_LAMBDA_FUNCTION_NAME'];
    process.env['NODE_ENV'] = 'production';
    expect(isAuthDiagnosticsEnabled(true)).toBe(false);
  });

  it('omits diagnostic payload when devDiagnostics is disabled', async () => {
    const srv = await startServer({
      devDiagnostics: false,
      verifyBrowserToken: async () => ({
        iss: ISSUER,
        client_id: CLIENT_ID,
        token_use: 'access',
        sub: 'SECRET_SUB_VALUE',
        auth_time: Math.floor(Date.parse('2026-12-19T15:55:00Z') / 1000),
        exp: Math.floor(Date.parse('2026-12-19T16:55:00Z') / 1000),
        jti: 'SECRET_JTI_VALUE',
        'cognito:groups': ['credit-guard:approver'],
      }),
    });
    try {
      const res = await fetch(`${srv.baseUrl}/api/session`, {
        method: 'POST',
        headers: { authorization: `Bearer ${fakeJwt({ token_use: 'access', sub: 'SECRET_SUB_VALUE' })}` },
      });
      expect(res.status).toBe(401);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body['diagnostic']).toBeUndefined();
      expect(JSON.stringify(body)).not.toContain('SECRET_SUB_VALUE');
    } finally {
      await srv.close();
    }
  });

  it('reports exact reasonCode, allow-listed token_use, and claim key names ONLY (never values) for all failure classes', async () => {
    process.env['NODE_ENV'] = 'development';
    delete process.env['AWS_LAMBDA_FUNCTION_NAME'];
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const nowSec = Math.floor(Date.parse('2026-12-19T16:00:00Z') / 1000);
    const baseAccessPayload: Record<string, unknown> = {
      iss: ISSUER,
      client_id: CLIENT_ID,
      token_use: 'access',
      sub: 'SENTINEL_SUB_SECRET_99',
      username: 'SENTINEL_USERNAME_SECRET',
      auth_time: nowSec - 60,
      exp: nowSec + 3600,
      jti: 'SENTINEL_JTI_SECRET_88',
      'cognito:groups': ['credit-guard:approver'],
    };

    const cases: Array<{
      readonly label: string;
      readonly expectedReason: string;
      readonly expectedTokenUse: string;
      readonly expectedClaims: readonly string[];
      readonly authHeader?: string;
      readonly verifyFn: (token: string) => Promise<Record<string, unknown>>;
    }> = [
      {
        label: 'missing-token',
        expectedReason: 'missing-token',
        expectedTokenUse: 'absent',
        expectedClaims: [],
        verifyFn: async () => baseAccessPayload,
      },
      {
        label: 'issuer-mismatch',
        expectedReason: 'issuer-mismatch',
        expectedTokenUse: 'access',
        expectedClaims: Object.keys(baseAccessPayload).sort(),
        authHeader: `Bearer ${fakeJwt(baseAccessPayload)}`,
        verifyFn: async () => {
          const e = new Error('Issuer not allowed');
          e.name = 'JwtInvalidIssuerError';
          throw e;
        },
      },
      {
        label: 'audience-mismatch',
        expectedReason: 'audience-mismatch',
        expectedTokenUse: 'id',
        expectedClaims: ['aud', 'auth_time', 'exp', 'iss', 'sub', 'token_use'],
        authHeader: `Bearer ${fakeJwt({ iss: ISSUER, aud: 'SENTINEL_AUD_SECRET', token_use: 'id', sub: 'SENTINEL_SUB_SECRET_99', auth_time: nowSec - 60, exp: nowSec + 3600 })}`,
        verifyFn: async () => {
          const e = new Error('client_id not allowed');
          e.name = 'CognitoJwtInvalidClientIdError';
          throw e;
        },
      },
      {
        label: 'token-use-mismatch',
        expectedReason: 'token-use-mismatch',
        expectedTokenUse: 'other',
        expectedClaims: ['token_use'],
        authHeader: `Bearer ${fakeJwt({ token_use: 'SENTINEL_CUSTOM_TOKEN_USE' })}`,
        verifyFn: async () => {
          const e = new Error('token_use not allowed');
          e.name = 'CognitoJwtInvalidTokenUseError';
          throw e;
        },
      },
      {
        label: 'expired',
        expectedReason: 'expired',
        expectedTokenUse: 'access',
        expectedClaims: Object.keys(baseAccessPayload).sort(),
        authHeader: `Bearer ${fakeJwt({ ...baseAccessPayload, exp: nowSec - 10 })}`,
        verifyFn: async () => {
          const e = new Error('Token expired');
          e.name = 'JwtExpiredError';
          throw e;
        },
      },
      {
        label: 'auth-time-stale',
        expectedReason: 'auth-time-stale',
        expectedTokenUse: 'access',
        expectedClaims: ['amr', ...Object.keys(baseAccessPayload)].sort(),
        authHeader: `Bearer ${fakeJwt({ ...baseAccessPayload, auth_time: nowSec + 600, amr: ['mfa'] })}`,
        verifyFn: async () => ({ ...baseAccessPayload, auth_time: nowSec + 600, amr: ['mfa'] }),
      },
      {
        label: 'missing-mfa-signal (real Cognito access token without amr/acr)',
        expectedReason: 'missing-mfa-signal',
        expectedTokenUse: 'access',
        expectedClaims: Object.keys(baseAccessPayload).sort(),
        authHeader: `Bearer ${fakeJwt(baseAccessPayload)}`,
        verifyFn: async () => ({ ...baseAccessPayload }),
      },
      {
        label: 'jwks-error',
        expectedReason: 'jwks-error',
        expectedTokenUse: 'access',
        expectedClaims: Object.keys(baseAccessPayload).sort(),
        authHeader: `Bearer ${fakeJwt(baseAccessPayload)}`,
        verifyFn: async () => {
          const e = new Error('Failed to fetch JWKS');
          e.name = 'FetchError';
          throw e;
        },
      },
    ];

    for (const c of cases) {
      const srv = await startServer({ devDiagnostics: true, verifyBrowserToken: c.verifyFn });
      try {
        const res = await fetch(`${srv.baseUrl}/api/session`, {
          method: 'POST',
          headers: c.authHeader ? { authorization: c.authHeader } : {},
        });
        expect(res.status, c.label).toBe(401);
        const body = (await res.json()) as {
          diagnostic?: { reasonCode: string; tokenUse: string; claimNames: string[] };
        };
        expect(body.diagnostic, c.label).toEqual({
          reasonCode: c.expectedReason,
          tokenUse: c.expectedTokenUse,
          claimNames: c.expectedClaims,
        });
        const serialized = JSON.stringify(body.diagnostic);
        for (const secret of [
          'SENTINEL_SUB_SECRET_99',
          'SENTINEL_USERNAME_SECRET',
          'SENTINEL_JTI_SECRET_88',
          'SENTINEL_AUD_SECRET',
          'SENTINEL_CUSTOM_TOKEN_USE',
          'SENTINEL_SIG_SECRET',
        ]) {
          expect(serialized, `${c.label} leaked ${secret}`).not.toContain(secret);
        }
      } finally {
        await srv.close();
      }
    }

    expect(warnSpy).toHaveBeenCalledTimes(cases.length);
    const allLogs = warnSpy.mock.calls.flat().join('\n');
    expect(allLogs).not.toContain('SENTINEL_SUB_SECRET_99');
    expect(allLogs).not.toContain('SENTINEL_SIG_SECRET');

    // Sanity check: existing demo dashboard server remains strict (zero auth weakening)
    const demo = await buildDemoDashboardServer();
    try {
      await new Promise<void>((resolve) => demo.server.listen(0, '127.0.0.1', resolve));
      const addr = demo.server.address() as AddressInfo;
      const unauth = await fetch(`http://127.0.0.1:${addr.port}/api/state`);
      expect(unauth.status).toBe(401);
    } finally {
      await new Promise<void>((resolve, reject) => demo.server.close((e) => (e ? reject(e) : resolve())));
    }
  });

  it('single-use PKCE callback calls /oauth2/token once under concurrent double-mount, clears URL, and rejects implicit hash', async () => {
    const { completeCognitoLogin, resetCognitoCallbackState } = await loadCognitoLoginModule();
    const store = new Map<string, string>();
    let currentHref = 'http://localhost:4174/?code=SENTINEL_CODE_123&state=state-abc';
    const replaceCalls: string[] = [];

    const mockWindow = {
      location: {
        get href() {
          return currentHref;
        },
        origin: 'http://localhost:4174',
      },
      history: {
        replaceState(_data: unknown, _title: string, url?: string | URL | null) {
          currentHref = url ? String(url) : currentHref;
          replaceCalls.push(currentHref);
        },
      },
    };
    const mockSessionStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    };
    vi.stubGlobal('window', mockWindow);
    vi.stubGlobal('sessionStorage', mockSessionStorage);

    const opts = {
      domain: 'credit-guard-demo.auth.us-east-1.amazoncognito.com',
      clientId: CLIENT_ID,
      redirectUri: 'http://localhost:4174/',
    };

    // 1. Concurrent double-invocation (React 18 StrictMode) hits /oauth2/token exactly once
    store.set(
      'credit-guard-cognito-pkce',
      JSON.stringify({ state: 'state-abc', verifier: 'verifier-xyz', ...opts }),
    );
    let tokenCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        tokenCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return {
          ok: true,
          status: 200,
          json: async () => ({ access_token: 'tok-once-only' }),
        };
      }),
    );

    const [t1, t2] = await Promise.all([completeCognitoLogin(opts), completeCognitoLogin(opts)]);
    expect(tokenCalls).toBe(1);
    expect(t1).toBe('tok-once-only');
    expect(t2).toBe('tok-once-only');
    expect(currentHref).toBe('http://localhost:4174/');
    expect(currentHref).not.toContain('SENTINEL_CODE_123');
    expect(store.size).toBe(0);
    expect(replaceCalls.length).toBe(1);

    // 2. Implicit fragment (#access_token=...) is rejected and cleared immediately without leaking value
    resetCognitoCallbackState();
    currentHref = 'http://localhost:4174/#access_token=SENTINEL_IMPLICIT_TOKEN&token_type=Bearer';
    await expect(completeCognitoLogin(opts)).rejects.toThrow(/implicit OAuth fragment/i);
    expect(currentHref).toBe('http://localhost:4174/');
    expect(currentHref).not.toContain('SENTINEL_IMPLICIT_TOKEN');

    // 3. Trailing-slash redirectUri mismatch fails closed and clears URL
    resetCognitoCallbackState();
    currentHref = 'http://localhost:4174/?code=SENTINEL_CODE_456&state=state-def';
    store.set(
      'credit-guard-cognito-pkce',
      JSON.stringify({
        state: 'state-def',
        verifier: 'verifier-xyz',
        ...opts,
        redirectUri: 'http://localhost:4174', // missing trailing slash
      }),
    );
    await expect(completeCognitoLogin(opts)).rejects.toThrow(/state or redirect_uri mismatch/i);
    expect(currentHref).toBe('http://localhost:4174/');
    expect(tokenCalls).toBe(1);
  });
});
