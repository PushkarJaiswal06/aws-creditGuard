import { describe, expect, it } from 'vitest';
import { fromLoopbackResponse, toLoopbackRequest } from '../../services/dashboard/src/lambda-host.js';
import { synthCreditGuardS02ResponseTemplate } from '../../infra/src/index.js';
// @ts-expect-error plain ESM script without type declarations
import { buildConsoleTemplate, CONSOLE_DENIED_WRITE_ACTIONS } from '../../scripts/console-template.mjs';

// Hosted operator console (Dec 20): same live dashboard server in a read-only Lambda behind a
// Function URL. These checks keep it from becoming a second, weaker way to act on AWS.

const DOMAIN = 'abc123.lambda-url.us-east-1.on.aws';
const event = (overrides: Record<string, unknown> = {}) => ({
  rawPath: '/api/incidents',
  rawQueryString: 'limit=5',
  headers: { origin: `https://${DOMAIN}`, authorization: 'Bearer t', host: DOMAIN, 'content-length': '2' },
  cookies: ['a=1', 'b=2'],
  body: Buffer.from('{}').toString('base64'),
  isBase64Encoded: true,
  requestContext: { domainName: DOMAIN, http: { method: 'post' } },
  ...overrides,
});

describe('Hosted console Lambda adapter', () => {
  it('drops a same-origin Origin header, keeps auth, joins cookies and decodes the body', () => {
    const req = toLoopbackRequest(event());
    expect(req.method).toBe('POST');
    expect(req.path).toBe('/api/incidents?limit=5');
    expect(req.headers['origin']).toBeUndefined();
    expect(req.headers['host']).toBeUndefined();
    expect(req.headers['content-length']).toBeUndefined();
    expect(req.headers['authorization']).toBe('Bearer t');
    expect(req.headers['cookie']).toBe('a=1; b=2');
    expect(req.body.toString('utf8')).toBe('{}');
  });

  it('keeps a foreign Origin so the server still refuses cross-origin calls', () => {
    const req = toLoopbackRequest(event({ headers: { origin: 'https://evil.example' } }));
    expect(req.headers['origin']).toBe('https://evil.example');
  });

  it('returns base64 bodies, moves set-cookie to cookies and adds HSTS and frame denial', () => {
    const res = fromLoopbackResponse(200, { 'content-type': 'text/html', 'set-cookie': ['s=1'], connection: 'close' }, Buffer.from('<html>'));
    expect(res.isBase64Encoded).toBe(true);
    expect(Buffer.from(res.body, 'base64').toString('utf8')).toBe('<html>');
    expect(res.cookies).toEqual(['s=1']);
    expect(res.headers['connection']).toBeUndefined();
    expect(res.headers['strict-transport-security']).toContain('max-age');
    expect(res.headers['x-frame-options']).toBe('DENY');
  });
});

describe('Hosted console stack template', () => {
  const t = buildConsoleTemplate({
    alias: 's02-pilot', accountId: '111122223333', region: 'us-east-1', tableName: 'credit-guard-response-s02-pilot',
    userPoolId: 'us-east-1_ABCdef123', issuer: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_ABCdef123',
    clientId: 'client123', approvalApiUrl: 'https://api.example/', cognitoDomain: 'https://login.example',
    targetResourceId: 'lambda:credit-guard-s02-pilot-rehearsal', codeBucket: 'bucket', codeKey: 'console-x.zip',
  }) as { Resources: Record<string, { Type: string; Properties: Record<string, unknown> }> };
  const statements = (t.Resources['ConsoleRole']!.Properties['Policies'] as Array<{ PolicyDocument: { Statement: Array<Record<string, unknown>> } }>)
    .flatMap((p) => p.PolicyDocument.Statement);
  const allows = statements.filter((s) => s['Effect'] === 'Allow');

  it('only allows table reads and the Cognito MFA lookup', () => {
    const allowed = allows.flatMap((s) => (Array.isArray(s['Action']) ? s['Action'] : [s['Action']]) as string[]);
    expect(allowed.sort()).toEqual(['cognito-idp:AdminGetUser', 'dynamodb:GetItem', 'dynamodb:Query']);
    expect(JSON.stringify(allows)).not.toContain('"*"');
  });

  it('denies the callback-token vault and every AWS write', () => {
    const vault = statements.find((s) => s['Sid'] === 'DenyCallbackTokenVault');
    expect(vault?.['Effect']).toBe('Deny');
    expect(JSON.stringify(vault?.['Condition'])).toContain('CALLBACK#*');
    const writes = statements.find((s) => s['Sid'] === 'DenyAllWrites');
    expect(writes?.['Effect']).toBe('Deny');
    for (const a of ['dynamodb:PutItem', 'lambda:PutFunctionConcurrency', 'ec2:StopInstances', 'states:SendTaskSuccess', 'iam:*']) {
      expect(CONSOLE_DENIED_WRITE_ACTIONS).toContain(a);
    }
  });

  it('serves through a Function URL; sign-in and authorization stay in the app (Cognito JWT + MFA)', () => {
    expect(t.Resources['ConsoleUrl']!.Properties['AuthType']).toBe('NONE');
    const env = (t.Resources['ConsoleFunction']!.Properties['Environment'] as { Variables: Record<string, string> }).Variables;
    expect(env['CREDIT_GUARD_COGNITO_USER_POOL_ID']).toBe('us-east-1_ABCdef123');
    expect(Object.keys(env).some((k) => /SECRET|PASSWORD|TOKEN/.test(k))).toBe(false);
    expect(env['CREDIT_GUARD_AUTH_DIAGNOSTICS']).toBeUndefined();
  });

  it('adds the hosted origin to the Cognito callback and logout URLs, and rejects non-https origins', () => {
    const template = synthCreditGuardS02ResponseTemplate({
      accountAlias: 'console-pilot', expectedAwsAccountId: '111122223333', region: 'us-east-1',
      enableManagedLogin: true, consoleUrls: [`https://${DOMAIN}/`],
    });
    const clients = Object.values((template['Resources'] ?? {}) as Record<string, { Type?: string; Properties?: Record<string, unknown> }>)
      .filter((r) => r.Type === 'AWS::Cognito::UserPoolClient');
    expect(clients).toHaveLength(1);
    expect(clients[0]!.Properties?.['CallbackURLs']).toEqual(['http://localhost:4174/', `https://${DOMAIN}/`]);
    expect(clients[0]!.Properties?.['LogoutURLs']).toEqual(['http://localhost:4174/', `https://${DOMAIN}/`]);
    expect(() =>
      synthCreditGuardS02ResponseTemplate({
        accountAlias: 'console-pilot', expectedAwsAccountId: '111122223333', region: 'us-east-1',
        enableManagedLogin: true, consoleUrls: ['http://insecure.example/'],
      }),
    ).toThrow(/https/);
  });
});
