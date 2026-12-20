import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_ACTION_MAX_AUTH_AGE_SECONDS,
  DEFAULT_VIEW_MAX_AUTH_AGE_SECONDS,
  hasClaimLevelMfaSignal,
  resolveAuthenticatedSessionClaims,
  type ApprovalHttpOrApiEvent,
  type CognitoAdminUserMfaClient,
  type ServerJwtAuthConfig,
} from '@credit-guard/response';
import type { VerifiedSessionClaims } from '@credit-guard/contracts';
import {
  renderDashboardHtml,
  signInOperatorSession,
  updateOnboardingProfile,
  type DashboardState,
  type OnboardingProfile,
} from './dashboard-model.js';

import {
  buildSafeAuthDiagnostic,
  classifyAuthError,
  isAuthDiagnosticsEnabled,
  type SafeAuthDiagnostic,
} from './auth-diagnostics.js';
import type { DashboardIncidentDataProvider } from './durable-state-provider.js';

export interface DashboardSettingsPersistence {
  loadOnboarding(scopeKey: string): Promise<Partial<OnboardingProfile> | null> | Partial<OnboardingProfile> | null;
  /**
   * `authorizationHeader` is the operator's own verified bearer token, so a persistence that
   * writes through the authenticated API (the hosted console) acts as that operator.
   */
  saveOnboarding(
    scopeKey: string,
    profile: OnboardingProfile,
    context?: { readonly authorizationHeader?: string },
  ): Promise<void> | void;
}

export interface DashboardServerOptions {
  readonly initialState: DashboardState;
  readonly authConfig: ServerJwtAuthConfig;
  readonly verifyBrowserToken?: (token: string) => Promise<Record<string, unknown>>;
  readonly cognitoUserPoolId?: string;
  readonly cognitoMfaClient?: CognitoAdminUserMfaClient;
  readonly maxViewAuthAgeSeconds?: number;
  readonly maxActionAuthAgeSeconds?: number;
  readonly expectedAccountAlias: string;
  readonly expectedAwsAccountId: string;
  readonly approvalHandler: (event: ApprovalHttpOrApiEvent) => Promise<unknown>;
  readonly webDistDir?: string;
  readonly allowedOrigins?: readonly string[];
  readonly serviceClock?: () => string;
  readonly settingsPersistence?: DashboardSettingsPersistence;
  readonly stateProvider?: DashboardIncidentDataProvider;
  /** FR-26: returns the Guard's own measured operating cost (authenticated read). */
  readonly guardCostProvider?: () => Promise<unknown>;
  /** EC2 inventory views and stop/undo cases from the trusted store (read-only). */
  readonly ec2Provider?: () => Promise<{
    readonly views: readonly unknown[];
    readonly cases: readonly unknown[];
    /** What this install actually watches, so the UI never implies unlimited coverage. */
    readonly coverage?: {
      readonly region: string;
      readonly lambdaTargets: number | null;
      readonly lambdaCap: number;
      readonly ec2Instances: number;
      readonly ec2SweepCap: number;
    };
  }>;
  /** Alert-only Bedrock token-spend view and recent alerts (read-only). */
  readonly bedrockProvider?: () => Promise<{ readonly view: unknown; readonly alerts: readonly unknown[] }>;
  /** FR-02: records a conservative-only workload guardrail edit (planned/protected window, mark protected). */
  readonly intentGuardrailHandler?: (params: {
    readonly claims: VerifiedSessionClaims;
    readonly change: Record<string, unknown>;
    readonly authorizationHeader?: string;
  }) => Promise<{ readonly accepted: boolean; readonly reason: string; readonly changes: readonly string[] }>;
  readonly simulatorLoopbackOnly?: boolean;
  readonly devDiagnostics?: boolean;
  readonly cognitoDomain?: string;
  readonly cognitoRedirectUri?: string;
  readonly onApprovalResult?: (params: {
    readonly state: DashboardState;
    readonly rawBody: string;
    readonly result: unknown;
  }) => Promise<DashboardState> | DashboardState;
}

const DEFAULT_WEB_DIST_DIR = fileURLToPath(new URL('../web/dist', import.meta.url));

function isLoopbackOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]')
    );
  } catch {
    return false;
  }
}

function resolveCorsHeaders(
  req: IncomingMessage,
  allowedOrigins?: readonly string[],
): { readonly headers: Record<string, string>; readonly originAllowed: boolean } {
  const origin = typeof req.headers['origin'] === 'string' ? req.headers['origin'] : undefined;
  const baseHeaders: Record<string, string> = {
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type, authorization',
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
  };
  if (!origin) {
    return { headers: baseHeaders, originAllowed: true };
  }
  const explicitlyAllowed = allowedOrigins
    ? allowedOrigins.includes(origin)
    : isLoopbackOrigin(origin);
  if (!explicitlyAllowed) {
    return { headers: baseHeaders, originAllowed: false };
  }
  return {
    headers: {
      ...baseHeaders,
      'access-control-allow-origin': origin,
      vary: 'Origin',
    },
    originAllowed: true,
  };
}

function contentTypeForPath(filePath: string): string {
  switch (extname(filePath).toLowerCase()) {
    case '.html':
      return 'text/html; charset=utf-8';
    case '.js':
    case '.mjs':
      return 'application/javascript; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.svg':
      return 'image/svg+xml';
    case '.json':
      return 'application/json; charset=utf-8';
    case '.png':
      return 'image/png';
    case '.ico':
      return 'image/x-icon';
    default:
      return 'application/octet-stream';
  }
}

function tryServeStaticAsset(
  res: ServerResponse,
  corsHeaders: Record<string, string>,
  webDistDir: string,
  urlPath: string,
): boolean {
  const indexPath = resolve(webDistDir, 'index.html');
  if (!existsSync(indexPath)) {
    return false;
  }

  const relativePath = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const resolvedPath = resolve(webDistDir, relativePath);
  const normalizedBase = webDistDir.endsWith(sep) ? webDistDir : `${webDistDir}${sep}`;
  if (resolvedPath !== indexPath && !resolvedPath.startsWith(normalizedBase)) {
    return false;
  }
  if (!existsSync(resolvedPath) || !statSync(resolvedPath).isFile()) {
    return false;
  }

  res.writeHead(200, {
    ...corsHeaders,
    'content-type': contentTypeForPath(resolvedPath),
  });
  res.end(readFileSync(resolvedPath));
  return true;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

function sendJson(
  res: ServerResponse,
  corsHeaders: Record<string, string>,
  statusCode: number,
  payload: unknown,
): void {
  res.writeHead(statusCode, {
    ...corsHeaders,
    'content-type': 'application/json; charset=utf-8',
  });
  res.end(JSON.stringify(payload));
}

function isAuthorizedDashboardRole(claims: VerifiedSessionClaims): boolean {
  return claims.roles.some((r) => r.startsWith('credit-guard:'));
}

/**
 * Creates a runnable, session-isolated, authenticated HTTP server for the Credit Guard
 * operator dashboard. Never exposes Step Functions callback tokens, rejects unauthenticated
 * reads and mutations, restricts CORS origins, and isolates state per authenticated user/account.
 */
export function createDashboardHttpServer(options: DashboardServerOptions): {
  readonly server: Server;
  readonly getState: () => DashboardState;
  readonly getStateForActor: (actorId: string) => DashboardState | null;
} {
  const webDistDir = options.webDistDir ?? DEFAULT_WEB_DIST_DIR;
  const serviceClock = options.serviceClock ?? (() => new Date().toISOString());
  const devDiagnosticsEnabled = isAuthDiagnosticsEnabled(options.devDiagnostics);
  const sessionStates = new Map<string, DashboardState>();
  const revokedTokenIds = new Set<string>();

  const sendAuthError = (
    res: ServerResponse,
    corsHeaders: Record<string, string>,
    auth: { readonly status: number; readonly error: string; readonly diagnostic?: SafeAuthDiagnostic },
  ): void => {
    if (devDiagnosticsEnabled && auth.diagnostic) {
      // Safe metadata only: reason code, allow-listed token_use enum, and claim key names (never values).
      console.warn(`[credit-guard auth-diag] ${JSON.stringify(auth.diagnostic)}`);
      sendJson(res, corsHeaders, auth.status, {
        error: auth.error,
        diagnostic: auth.diagnostic,
      });
      return;
    }
    sendJson(res, corsHeaders, auth.status, { error: auth.error });
  };

  const scopeKeyForClaims = (claims: VerifiedSessionClaims): string =>
    `${claims.accountAlias}::${claims.subjectId}`;

  const authenticateRequest = async (
    req: IncomingMessage,
    maxAuthAgeSeconds = options.maxViewAuthAgeSeconds ?? DEFAULT_VIEW_MAX_AUTH_AGE_SECONDS,
  ): Promise<
    | { readonly ok: true; readonly claims: VerifiedSessionClaims; readonly scopeKey: string; readonly mfaAssured: boolean }
    | { readonly ok: false; readonly status: number; readonly error: string; readonly diagnostic?: SafeAuthDiagnostic }
  > => {
    const authHeader = req.headers['authorization'];
    if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
      return {
        ok: false,
        status: 401,
        error: 'AuthenticationRequired',
        ...(devDiagnosticsEnabled
          ? { diagnostic: buildSafeAuthDiagnostic({ reasonCode: 'missing-token' }) }
          : {}),
      };
    }
    const rawToken = authHeader.slice('Bearer '.length).trim();
    if (!rawToken) {
      return {
        ok: false,
        status: 401,
        error: 'AuthenticationRequired',
        ...(devDiagnosticsEnabled
          ? { diagnostic: buildSafeAuthDiagnostic({ reasonCode: 'missing-token' }) }
          : {}),
      };
    }
    let verified: Record<string, unknown> | undefined;
    let claims: VerifiedSessionClaims;
    try {
      verified = options.verifyBrowserToken
        ? await options.verifyBrowserToken(rawToken)
        : undefined;
      claims = await resolveAuthenticatedSessionClaims({
        event: {
          authorizationHeader: authHeader,
          headers: { authorization: authHeader },
          ...(verified ? { requestContext: { authorizer: { jwt: { claims: verified } } } } : {}),
        },
        authConfig: options.authConfig,
        expectedAccountAlias: options.expectedAccountAlias,
        expectedAwsAccountId: options.expectedAwsAccountId,
        serviceClock,
        maxAuthAgeSeconds,
        cognitoUserPoolId: options.cognitoUserPoolId,
        cognitoMfaClient: options.cognitoMfaClient,
      });
    } catch (err) {
      return {
        ok: false,
        status: 401,
        error: err instanceof Error ? err.message : 'InvalidBearerToken',
        ...(devDiagnosticsEnabled
          ? {
              diagnostic: buildSafeAuthDiagnostic({
                reasonCode: classifyAuthError(err),
                ...(verified ? { claims: verified } : { rawToken }),
              }),
            }
          : {}),
      };
    }

    const nowMs = Date.parse(serviceClock());
    if (nowMs >= Date.parse(claims.expiresAtUtc)) {
      return {
        ok: false,
        status: 401,
        error: 'SessionExpired',
        ...(devDiagnosticsEnabled
          ? {
              diagnostic: buildSafeAuthDiagnostic({
                reasonCode: 'expired',
                ...(verified ? { claims: verified } : { rawToken }),
              }),
            }
          : {}),
      };
    }
    if (nowMs < Date.parse(claims.authTimeUtc)) {
      return {
        ok: false,
        status: 401,
        error: 'SessionExpired',
        ...(devDiagnosticsEnabled
          ? {
              diagnostic: buildSafeAuthDiagnostic({
                reasonCode: 'auth-time-stale',
                ...(verified ? { claims: verified } : { rawToken }),
              }),
            }
          : {}),
      };
    }
    if (claims.tokenId && revokedTokenIds.has(claims.tokenId)) {
      return {
        ok: false,
        status: 401,
        error: 'SessionRevoked',
        ...(devDiagnosticsEnabled
          ? {
              diagnostic: buildSafeAuthDiagnostic({
                reasonCode: 'session-revoked',
                ...(verified ? { claims: verified } : { rawToken }),
              }),
            }
          : {}),
      };
    }
    if (
      claims.accountAlias !== options.expectedAccountAlias ||
      claims.expectedAwsAccountId !== options.expectedAwsAccountId
    ) {
      return {
        ok: false,
        status: 403,
        error: 'AccountScopeDenied',
        ...(devDiagnosticsEnabled
          ? {
              diagnostic: buildSafeAuthDiagnostic({
                reasonCode: 'account-scope-denied',
                ...(verified ? { claims: verified } : { rawToken }),
              }),
            }
          : {}),
      };
    }
    const mfaAssured =
      claims.mfaAssurance === 'pool-required-totp' || hasClaimLevelMfaSignal(claims.amr);
    if (!mfaAssured) {
      return {
        ok: false,
        status: 401,
        error: 'MfaRequired',
        ...(devDiagnosticsEnabled
          ? {
              diagnostic: buildSafeAuthDiagnostic({
                reasonCode: 'missing-mfa-signal',
                ...(verified ? { claims: verified } : { rawToken }),
              }),
            }
          : {}),
      };
    }
    if (!isAuthorizedDashboardRole(claims)) {
      return {
        ok: false,
        status: 403,
        error: 'InsufficientRole',
        ...(devDiagnosticsEnabled
          ? {
              diagnostic: buildSafeAuthDiagnostic({
                reasonCode: 'missing-role',
                ...(verified ? { claims: verified } : { rawToken }),
              }),
            }
          : {}),
      };
    }
    return {
      ok: true,
      claims,
      scopeKey: scopeKeyForClaims(claims),
      mfaAssured,
    };
  };

  const getOrInitUserState = async (
    claims: VerifiedSessionClaims,
    mfaAssured: boolean,
  ): Promise<DashboardState> => {
    const scopeKey = scopeKeyForClaims(claims);
    let userState = sessionStates.get(scopeKey);
    if (!userState) {
      userState = structuredClone(options.initialState);
      if (options.settingsPersistence) {
        const saved = await options.settingsPersistence.loadOnboarding(scopeKey);
        if (saved) {
          userState = updateOnboardingProfile(userState, saved);
          const nextForecast =
            userState.onboarding.accountMode === 'paid'
              ? (userState.paidForecast ?? userState.forecast)
              : (userState.freeForecast ?? userState.forecast);
          userState = { ...userState, forecast: nextForecast };
        }
      }
    }
    userState = signInOperatorSession(userState, {
      actorId: claims.subjectId,
      issuer: claims.issuer,
      audience: options.authConfig.expectedAudience,
      mfaAssured,
      mfaAssurance: claims.mfaAssurance ?? (hasClaimLevelMfaSignal(claims.amr) ? 'claim-amr' : null),
      roles: claims.roles,
      expiresAtUtc: claims.expiresAtUtc,
    });
    sessionStates.set(scopeKey, userState);
    return userState;
  };

  const server = createServer(async (req, res) => {
    const urlPath = (req.url ?? '/').split('?')[0] ?? '/';
    const method = (req.method ?? 'GET').toUpperCase();
    const cors = resolveCorsHeaders(req, options.allowedOrigins);

    if (!cors.originAllowed) {
      sendJson(res, cors.headers, 403, { error: 'OriginNotAllowed' });
      return;
    }

    if (method === 'OPTIONS') {
      res.writeHead(204, cors.headers);
      res.end();
      return;
    }

    try {
      if (method === 'GET' && urlPath === '/') {
        if (tryServeStaticAsset(res, cors.headers, webDistDir, '/')) {
          return;
        }
        res.writeHead(200, {
          ...cors.headers,
          'content-type': 'text/html; charset=utf-8',
        });
        // Render only unauthenticated shell metadata on GET /; never leak incident/funding data
        res.end(
          renderDashboardHtml({
            ...options.initialState,
            incident: null,
            evidence: [],
            proposal: null,
            forecast: null,
            freeForecast: null,
            paidForecast: null,
            notifications: [],
            protectedWorkloads: [],
            revisions: [],
            auditHistory: [],
          }),
        );
        return;
      }

      if (method === 'GET' && urlPath.startsWith('/assets/')) {
        if (tryServeStaticAsset(res, cors.headers, webDistDir, urlPath)) {
          return;
        }
        sendJson(res, cors.headers, 404, { error: 'AssetNotFound' });
        return;
      }

      if (method === 'GET' && urlPath === '/api/public-config') {
        sendJson(res, cors.headers, 200, {
          issuer: options.authConfig.expectedIssuer,
          audience: options.authConfig.expectedAudience,
          accountAlias: options.expectedAccountAlias,
          region: options.initialState.onboarding.region,
          provenance: options.initialState.provenance,
          simulatorLoopbackOnly: options.simulatorLoopbackOnly ?? true,
          ...(options.cognitoDomain ? { cognitoDomain: options.cognitoDomain } : {}),
          ...(options.cognitoRedirectUri ? { cognitoRedirectUri: options.cognitoRedirectUri } : {}),
        });
        return;
      }

      if (method === 'POST' && urlPath === '/api/intent-guardrails') {
        const auth = await authenticateRequest(req);
        if (!auth.ok) {
          sendAuthError(res, cors.headers, auth);
          return;
        }
        if (!options.intentGuardrailHandler) {
          sendJson(res, cors.headers, 501, { accepted: false, reason: 'Guardrail edits are not configured' });
          return;
        }
        const body = await readJsonBody(req);
        const guardrailAuth = req.headers['authorization'];
        const result = await options.intentGuardrailHandler({
          claims: auth.claims,
          change: body,
          ...(typeof guardrailAuth === 'string' ? { authorizationHeader: guardrailAuth } : {}),
        });
        sendJson(res, cors.headers, result.accepted ? 200 : 422, result);
        return;
      }

      if (method === 'GET' && urlPath === '/api/guard-cost') {
        const auth = await authenticateRequest(req);
        if (!auth.ok) {
          sendAuthError(res, cors.headers, auth);
          return;
        }
        if (!options.guardCostProvider) {
          sendJson(res, cors.headers, 200, { report: null, reason: 'guard-cost-not-configured' });
          return;
        }
        try {
          sendJson(res, cors.headers, 200, { report: await options.guardCostProvider() });
        } catch {
          sendJson(res, cors.headers, 200, { report: null, reason: 'guard-cost-unavailable' });
        }
        return;
      }

      if (method === 'GET' && urlPath === '/api/ec2') {
        const auth = await authenticateRequest(req);
        if (!auth.ok) {
          sendAuthError(res, cors.headers, auth);
          return;
        }
        if (!options.ec2Provider) {
          sendJson(res, cors.headers, 200, { views: [], cases: [], reason: 'ec2-unavailable' });
          return;
        }
        try {
          sendJson(res, cors.headers, 200, await options.ec2Provider());
        } catch {
          sendJson(res, cors.headers, 200, { views: [], cases: [], reason: 'ec2-read-failed' });
        }
        return;
      }

      if (method === 'GET' && urlPath === '/api/bedrock') {
        const auth = await authenticateRequest(req);
        if (!auth.ok) {
          sendAuthError(res, cors.headers, auth);
          return;
        }
        if (!options.bedrockProvider) {
          sendJson(res, cors.headers, 200, { view: null, alerts: [], reason: 'bedrock-unavailable' });
          return;
        }
        try {
          sendJson(res, cors.headers, 200, await options.bedrockProvider());
        } catch {
          sendJson(res, cors.headers, 200, { view: null, alerts: [], reason: 'bedrock-read-failed' });
        }
        return;
      }

      if (method === 'GET' && urlPath === '/api/incidents') {
        const auth = await authenticateRequest(req);
        if (!auth.ok) {
          sendAuthError(res, cors.headers, auth);
          return;
        }
        const incidents = options.stateProvider?.listIncidents
          ? await options.stateProvider.listIncidents({ claims: auth.claims })
          : (() => {
              const inc = options.initialState.incident;
              return inc
                ? [
                    {
                      incidentId: inc.incidentId,
                      revision: 1,
                      resourceId: inc.resourceId,
                      status: inc.status,
                      provenance: options.initialState.provenance,
                      recordedAtUtc: inc.lastObservedUtc,
                      hasProposal: options.initialState.proposal !== null,
                    },
                  ]
                : [];
            })();
        sendJson(res, cors.headers, 200, { incidents });
        return;
      }

      if (method === 'GET' && (urlPath === '/api/state' || urlPath === '/api/dashboard-state')) {
        const auth = await authenticateRequest(req);
        if (!auth.ok) {
          sendAuthError(res, cors.headers, auth);
          return;
        }
        const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        const requestedIncidentId = parsedUrl.searchParams.get('incidentId');
        const userState = await getOrInitUserState(auth.claims, auth.mfaAssured);
        const payload = options.stateProvider
          ? await options.stateProvider.loadAuthenticatedDashboardState({
              claims: auth.claims,
              requestedIncidentId,
              baseState: userState,
            })
          : userState;
        sendJson(res, cors.headers, 200, payload);
        return;
      }

      if (method === 'POST' && urlPath === '/api/onboarding') {
        const auth = await authenticateRequest(req);
        if (!auth.ok) {
          sendAuthError(res, cors.headers, auth);
          return;
        }
        const currentUserState = await getOrInitUserState(auth.claims, auth.mfaAssured);
        const body = await readJsonBody(req);
        const updatedOnboarding = updateOnboardingProfile(currentUserState, {
          ...(body['accountMode'] === 'free' || body['accountMode'] === 'paid'
            ? { accountMode: body['accountMode'] }
            : {}),
          ...(typeof body['monthlyBudgetUsd'] === 'number'
            ? { monthlyBudgetUsd: Math.max(0, body['monthlyBudgetUsd']) }
            : body['monthlyBudgetUsd'] === null
              ? { monthlyBudgetUsd: null }
              : {}),
          ...(body['protectionStatus'] === 'opted-in' ||
          body['protectionStatus'] === 'protected' ||
          body['protectionStatus'] === 'unmanaged'
            ? { protectionStatus: body['protectionStatus'] }
            : {}),
          ...(Array.isArray(body['monitoredRegions'])
            ? { monitoredRegions: body['monitoredRegions'].map(String) }
            : {}),
          ...(typeof body['notificationContact'] === 'string'
            ? { notificationContact: body['notificationContact'] }
            : {}),
        });
        const nextForecast =
          updatedOnboarding.onboarding.accountMode === 'paid'
            ? (currentUserState.paidForecast ?? currentUserState.forecast)
            : (currentUserState.freeForecast ?? currentUserState.forecast);
        const savedState: DashboardState = {
          ...updatedOnboarding,
          forecast: nextForecast,
        };
        if (options.settingsPersistence) {
          const settingsAuth = req.headers['authorization'];
          try {
            await options.settingsPersistence.saveOnboarding(auth.scopeKey, savedState.onboarding, {
              ...(typeof settingsAuth === 'string' ? { authorizationHeader: settingsAuth } : {}),
            });
          } catch (err) {
            sendJson(res, cors.headers, 502, {
              error: err instanceof Error ? err.message : 'Settings could not be saved',
            });
            return;
          }
        }
        sessionStates.set(auth.scopeKey, savedState);
        sendJson(res, cors.headers, 200, savedState.onboarding);
        return;
      }

      if (method === 'POST' && urlPath === '/api/session') {
        const auth = await authenticateRequest(req);
        if (!auth.ok) {
          sendAuthError(res, cors.headers, auth);
          return;
        }
        const userState = await getOrInitUserState(auth.claims, auth.mfaAssured);
        sendJson(res, cors.headers, 200, userState.session);
        return;
      }

      if (method === 'POST' && urlPath === '/api/session/sign-out') {
        const auth = await authenticateRequest(req);
        if (!auth.ok) {
          sendAuthError(res, cors.headers, auth);
          return;
        }
        if (auth.claims.tokenId) {
          revokedTokenIds.add(auth.claims.tokenId);
        }
        const current = await getOrInitUserState(auth.claims, auth.mfaAssured);
        const signedOut: DashboardState = {
          ...current,
          session: {
            ...current.session,
            signedIn: false,
            actorId: null,
            mfaAssured: false,
            roles: [],
            expiresAtUtc: null,
          },
        };
        sessionStates.set(auth.scopeKey, signedOut);
        sendJson(res, cors.headers, 200, signedOut.session);
        return;
      }

      if (method === 'POST' && urlPath === '/v1/approvals') {
        const auth = await authenticateRequest(
          req,
          options.maxActionAuthAgeSeconds ?? DEFAULT_ACTION_MAX_AUTH_AGE_SECONDS,
        );
        if (!auth.ok) {
          sendAuthError(res, cors.headers, auth);
          return;
        }
        const rawChunks: Buffer[] = [];
        for await (const chunk of req) {
          rawChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const rawBody = Buffer.concat(rawChunks).toString('utf8');
        const authHeader = req.headers['authorization'];
        const result = await options.approvalHandler({
          version: '2.0',
          rawPath: '/v1/approvals',
          body: rawBody,
          isBase64Encoded: false,
          headers: {
            authorization: typeof authHeader === 'string' ? authHeader : undefined,
          },
          authorizationHeader: typeof authHeader === 'string' ? authHeader : undefined,
          requestContext: {
            http: { method: 'POST', path: '/v1/approvals' },
          },
        });
        if (options.onApprovalResult) {
          const userState = await getOrInitUserState(auth.claims, auth.mfaAssured);
          const nextState = await options.onApprovalResult({ state: userState, rawBody, result });
          sessionStates.set(auth.scopeKey, nextState);
        }
        sendJson(res, cors.headers, 200, result);
        return;
      }

      sendJson(res, cors.headers, 404, { error: 'NotFound' });
    } catch (err) {
      sendJson(res, cors.headers, 401, {
        error: err instanceof Error ? err.message : 'Request rejected',
      });
    }
  });

  return {
    server,
    // Read-only base snapshot so no caller can accidentally observe another operator's session state
    getState: () => options.initialState,
    getStateForActor: (actorId: string) =>
      sessionStates.get(`${options.expectedAccountAlias}::${actorId}`) ?? null,
  };
}
