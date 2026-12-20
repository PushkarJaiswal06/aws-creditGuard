import { request, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { buildLiveDashboardServerFromEnv } from './live-cli.js';

/**
 * Hosted operator console: runs the same live dashboard server inside one Lambda behind a
 * Function URL. The server keeps doing all authentication itself (Cognito JWT on every API call,
 * pool-required TOTP MFA); approvals are proxied to the JWT-protected API Gateway route exactly as
 * in the local console. The Lambda role is read-only (see scripts/console-template.mjs).
 */

export interface FunctionUrlEvent {
  readonly rawPath?: string;
  readonly rawQueryString?: string;
  readonly headers?: Readonly<Record<string, string | undefined>>;
  readonly cookies?: readonly string[];
  readonly body?: string;
  readonly isBase64Encoded?: boolean;
  readonly requestContext: {
    readonly domainName: string;
    readonly http: { readonly method: string };
  };
}

export interface FunctionUrlResult {
  readonly statusCode: number;
  readonly headers: Record<string, string>;
  readonly cookies?: string[];
  readonly body: string;
  readonly isBase64Encoded: boolean;
}

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'host', 'content-length']);

/** Maps a Function URL event to a loopback HTTP request for the in-process dashboard server. */
export function toLoopbackRequest(event: FunctionUrlEvent): {
  readonly method: string;
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly body: Buffer;
} {
  const method = (event.requestContext.http.method || 'GET').toUpperCase();
  const path = `${event.rawPath || '/'}${event.rawQueryString ? `?${event.rawQueryString}` : ''}`;
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(event.headers ?? {})) {
    if (v === undefined) continue;
    const key = k.toLowerCase();
    if (HOP_BY_HOP.has(key)) continue;
    headers[key] = v;
  }
  // Same-origin requests from the hosted page need no CORS allow-list; foreign origins are kept
  // so the server still refuses them (OriginNotAllowed).
  if (headers['origin'] === `https://${event.requestContext.domainName}`) {
    delete headers['origin'];
  }
  if (event.cookies && event.cookies.length > 0) {
    headers['cookie'] = event.cookies.join('; ');
  }
  const body = event.body
    ? Buffer.from(event.body, event.isBase64Encoded ? 'base64' : 'utf8')
    : Buffer.alloc(0);
  return { method, path, headers, body };
}

/** Maps the loopback response back to a Function URL result (body always base64). */
export function fromLoopbackResponse(
  statusCode: number,
  headers: IncomingHttpHeaders,
  body: Buffer,
): FunctionUrlResult {
  const out: Record<string, string> = {};
  let cookies: string[] | undefined;
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined) continue;
    const key = k.toLowerCase();
    if (key === 'set-cookie') {
      cookies = Array.isArray(v) ? [...v] : [String(v)];
      continue;
    }
    if (key === 'connection' || key === 'transfer-encoding' || key === 'keep-alive') continue;
    out[key] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  out['strict-transport-security'] = 'max-age=31536000';
  out['x-frame-options'] = 'DENY';
  return {
    statusCode,
    headers: out,
    ...(cookies ? { cookies } : {}),
    body: body.toString('base64'),
    isBase64Encoded: true,
  };
}

let portPromise: Promise<number> | null = null;

function ensureServer(): Promise<number> {
  if (!portPromise) {
    const { server } = buildLiveDashboardServerFromEnv(process.env);
    portPromise = new Promise<number>((resolvePort, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolvePort((server.address() as AddressInfo).port));
    });
  }
  return portPromise;
}

export async function handler(event: FunctionUrlEvent): Promise<FunctionUrlResult> {
  const port = await ensureServer();
  const req = toLoopbackRequest(event);
  return new Promise<FunctionUrlResult>((resolveResult) => {
    const upstream = request(
      {
        host: '127.0.0.1',
        port,
        method: req.method,
        path: req.path,
        headers: { ...req.headers, 'content-length': String(req.body.length) },
        timeout: 25_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolveResult(fromLoopbackResponse(res.statusCode ?? 502, res.headers, Buffer.concat(chunks))));
      },
    );
    const fail = (reason: string) =>
      resolveResult({
        statusCode: 502,
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
        body: Buffer.from(JSON.stringify({ error: 'ConsoleUnavailable', reason })).toString('base64'),
        isBase64Encoded: true,
      });
    upstream.on('timeout', () => {
      upstream.destroy();
      fail('timeout');
    });
    upstream.on('error', () => fail('loopback-error'));
    upstream.end(req.body);
  });
}
