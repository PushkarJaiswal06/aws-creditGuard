import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  verifyInboundIdentityClaims,
  type ApprovalHttpOrApiEvent,
  type ServerJwtAuthConfig,
} from '@credit-guard/response';
import {
  renderDashboardHtml,
  signInOperatorSession,
  updateOnboardingProfile,
  type DashboardState,
} from './dashboard-model.js';

export interface DashboardServerOptions {
  readonly initialState: DashboardState;
  readonly authConfig: ServerJwtAuthConfig;
  readonly expectedAccountAlias: string;
  readonly expectedAwsAccountId: string;
  readonly approvalHandler: (event: ApprovalHttpOrApiEvent) => Promise<unknown>;
  readonly webDistDir?: string;
  readonly onApprovalResult?: (params: {
    readonly state: DashboardState;
    readonly rawBody: string;
    readonly result: unknown;
  }) => Promise<DashboardState> | DashboardState;
}

const DEFAULT_WEB_DIST_DIR = fileURLToPath(new URL('../web/dist', import.meta.url));

const CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type, authorization',
};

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

function tryServeStaticAsset(res: ServerResponse, webDistDir: string, urlPath: string): boolean {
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
    ...CORS_HEADERS,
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

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  res.writeHead(statusCode, {
    ...CORS_HEADERS,
    'content-type': 'application/json; charset=utf-8',
  });
  res.end(JSON.stringify(payload));
}

/**
 * Creates a runnable authenticated HTTP server for the Credit Guard operator dashboard.
 * Never exposes Step Functions callback tokens and forwards `/v1/approvals` requests
 * with verified `Authorization` headers to `approvalHandler`.
 */
export function createDashboardHttpServer(options: DashboardServerOptions): {
  readonly server: Server;
  readonly getState: () => DashboardState;
} {
  let state = options.initialState;
  const webDistDir = options.webDistDir ?? DEFAULT_WEB_DIST_DIR;

  const server = createServer(async (req, res) => {
    const urlPath = (req.url ?? '/').split('?')[0] ?? '/';
    const method = (req.method ?? 'GET').toUpperCase();

    if (method === 'OPTIONS') {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }

    try {
      if (method === 'GET' && urlPath === '/') {
        if (tryServeStaticAsset(res, webDistDir, '/')) {
          return;
        }
        res.writeHead(200, {
          ...CORS_HEADERS,
          'content-type': 'text/html; charset=utf-8',
        });
        res.end(renderDashboardHtml(state));
        return;
      }

      if (method === 'GET' && urlPath.startsWith('/assets/')) {
        if (tryServeStaticAsset(res, webDistDir, urlPath)) {
          return;
        }
        sendJson(res, 404, { error: 'AssetNotFound' });
        return;
      }

      if (method === 'GET' && (urlPath === '/api/state' || urlPath === '/api/dashboard-state')) {
        sendJson(res, 200, state);
        return;
      }

      if (method === 'POST' && urlPath === '/api/onboarding') {
        const body = await readJsonBody(req);
        const updatedOnboarding = updateOnboardingProfile(state, {
          ...(body['accountMode'] === 'free' || body['accountMode'] === 'paid'
            ? { accountMode: body['accountMode'] }
            : {}),
          ...(typeof body['monthlyBudgetUsd'] === 'number'
            ? { monthlyBudgetUsd: Math.max(0, body['monthlyBudgetUsd']) }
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
            ? (state.paidForecast ?? state.forecast)
            : (state.freeForecast ?? state.forecast);
        state = {
          ...updatedOnboarding,
          forecast: nextForecast,
        };
        sendJson(res, 200, state.onboarding);
        return;
      }

      if (method === 'POST' && urlPath === '/api/session') {
        const authHeader = req.headers['authorization'];
        const claims = verifyInboundIdentityClaims({
          event: {
            authorizationHeader: typeof authHeader === 'string' ? authHeader : undefined,
            headers: {
              authorization: typeof authHeader === 'string' ? authHeader : undefined,
            },
          },
          authConfig: options.authConfig,
          expectedAccountAlias: options.expectedAccountAlias,
          expectedAwsAccountId: options.expectedAwsAccountId,
        });
        const mfaAssured =
          claims.amr.includes('mfa') || claims.amr.includes('hwk') || claims.amr.includes('otp');
        state = signInOperatorSession(state, {
          actorId: claims.subjectId,
          issuer: claims.issuer,
          audience: options.authConfig.expectedAudience,
          mfaAssured,
          roles: claims.roles,
          expiresAtUtc: claims.expiresAtUtc,
        });
        sendJson(res, 200, state.session);
        return;
      }

      if (method === 'POST' && urlPath === '/api/session/sign-out') {
        state = {
          ...state,
          session: {
            ...state.session,
            signedIn: false,
            actorId: null,
            mfaAssured: false,
            roles: [],
            expiresAtUtc: null,
          },
        };
        sendJson(res, 200, state.session);
        return;
      }

      if (method === 'POST' && urlPath === '/v1/approvals') {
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
          state = await options.onApprovalResult({ state, rawBody, result });
        }
        sendJson(res, 200, result);
        return;
      }

      sendJson(res, 404, { error: 'NotFound' });
    } catch (err) {
      sendJson(res, 401, {
        error: err instanceof Error ? err.message : 'Request rejected',
      });
    }
  });

  return {
    server,
    getState: () => state,
  };
}
