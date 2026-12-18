import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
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
  res.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8' });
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

  const server = createServer(async (req, res) => {
    const urlPath = (req.url ?? '/').split('?')[0] ?? '/';
    const method = (req.method ?? 'GET').toUpperCase();

    try {
      if (method === 'GET' && urlPath === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(renderDashboardHtml(state));
        return;
      }

      if (method === 'GET' && urlPath === '/api/state') {
        sendJson(res, 200, state);
        return;
      }

      if (method === 'POST' && urlPath === '/api/onboarding') {
        const body = await readJsonBody(req);
        state = updateOnboardingProfile(state, {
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
