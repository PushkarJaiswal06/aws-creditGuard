import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import {
  SCHEMA_VERSION_V1,
  VerifiedSessionClaimsSchema,
  type ResponseControlState,
} from '@credit-guard/contracts';
import {
  PRICE_CATALOG_V1,
  REHEARSAL_LAMBDA_ID,
  WINTER_FEST_ACCOUNT,
  WINTER_FEST_REGION,
  buildRehearsalWorkloadIntent,
  runLocalReplay,
} from '@credit-guard/estimator';
import {
  InMemoryDynamoDbResponseStore,
  SimulatedAwsLambdaTarget,
  buildDefaultCedarPolicySet,
  createAwsSdkCognitoAdminUserMfaClient,
  createS02WorkerHandlers,
  resolveAuthenticatedSessionClaims,
  verifyAuditChain,
  type CognitoAdminUserMfaClient,
} from '@credit-guard/response';
import {
  createDashboardHttpServer,
  createInitialDashboardState,
} from '../../services/dashboard/src/index.js';
import { synthCreditGuardS02ResponseTemplate } from '../../infra/src/index.js';

const EXPECTED_AWS_ACCOUNT_ID = '111122223333';
const USER_POOL_ID = 'us-east-1_ExamplePool1';
const ISSUER = `https://cognito-idp.${WINTER_FEST_REGION}.amazonaws.com/${USER_POOL_ID}`;
const CLIENT_ID = 'exampleclient123';
const HS256_SECRET = 'test-mfa-assurance-hs256-secret';
const NOW_UTC = '2026-12-18T22:25:00Z';
const NOW_SEC = Math.floor(Date.parse(NOW_UTC) / 1000);

function signHs256(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = createHmac('sha256', HS256_SECRET)
    .update(`${header}.${body}`)
    .digest('base64url');
  return `${header}.${body}.${sig}`;
}

async function setupWorkerFixture(opts: {
  readonly cognitoMfaClient?: CognitoAdminUserMfaClient;
  readonly cognitoUserPoolId?: string;
  readonly serviceClock?: () => string;
}) {
  const replay = runLocalReplay().run2PostRehearsal;
  const proposal = replay.proposal!;
  const store = new InMemoryDynamoDbResponseStore();
  await store.putTrustedPriceCatalog(PRICE_CATALOG_V1);
  await store.putTrustedWorkloadIntent(
    buildRehearsalWorkloadIntent({
      referenceUtc: NOW_UTC,
      protectionStatus: 'opted-in',
      resourceId: REHEARSAL_LAMBDA_ID,
    }),
  );
  const controlState: ResponseControlState = {
    schemaVersion: SCHEMA_VERSION_V1,
    accountAlias: WINTER_FEST_ACCOUNT,
    expectedAwsAccountId: EXPECTED_AWS_ACCOUNT_ID,
    region: WINTER_FEST_REGION,
    resourceId: REHEARSAL_LAMBDA_ID,
    protectionStatus: 'opted-in',
    globalPause: false,
    dryRun: false,
    emergencyBrakeEnabled: true,
    policyVersion: 'cedar-v1.0.0-ask-default',
    standingPolicies: [],
    cedarPolicySet: buildDefaultCedarPolicySet({
      policyVersion: 'cedar-v1.0.0-ask-default',
      accountAlias: WINTER_FEST_ACCOUNT,
      region: WINTER_FEST_REGION,
      resourceId: REHEARSAL_LAMBDA_ID,
    }),
    updatedAtUtc: NOW_UTC,
  };
  await store.putTrustedControlState(controlState);
  await store.putTrustedActorIdentity({
    actorId: 'operator-sub-1',
    actorType: 'human-operator',
    accountAlias: WINTER_FEST_ACCOUNT,
    expectedAwsAccountId: EXPECTED_AWS_ACCOUNT_ID,
    roles: ['credit-guard:approver', 'credit-guard:undo-operator'],
    authenticatedAtUtc: new Date((NOW_SEC - 120) * 1000).toISOString(),
    sessionExpiresAtUtc: new Date((NOW_SEC + 3600) * 1000).toISOString(),
    mfaVerified: true,
  });

  const serviceClock = opts.serviceClock ?? (() => NOW_UTC);
  const workers = createS02WorkerHandlers({
    store,
    lambdaClient: new SimulatedAwsLambdaTarget({
      functionName: REHEARSAL_LAMBDA_ID,
      initialReservedConcurrentExecutions: null,
    }),
    callbackClient: {
      async sendTaskSuccess() {},
      async sendTaskFailure() {},
    },
    authConfig: {
      expectedIssuer: ISSUER,
      expectedAudience: CLIENT_ID,
      hmacSha256Secret: HS256_SECRET,
      trustApiGatewayAuthorizer: true,
    },
    cognitoUserPoolId: opts.cognitoUserPoolId ?? USER_POOL_ID,
    cognitoMfaClient: opts.cognitoMfaClient,
    serviceClock,
    accountAlias: WINTER_FEST_ACCOUNT,
    expectedAwsAccountId: EXPECTED_AWS_ACCOUNT_ID,
    region: WINTER_FEST_REGION,
    mutationsEnabled: false,
  });

  await workers.initCallbackHandler({
    executionId: 'exec-mfa-1',
    phase: 'execute',
    taskToken: 'private-task-token-1',
    proposal,
  });

  return { store, workers, proposal };
}

describe('Server-side MFA assurance (claim-amr vs pool-required-totp via AdminGetUser)', () => {
  it('contract accepts empty amr ONLY with mfaAssurance=pool-required-totp and never synthesizes amr', () => {
    const base = {
      schemaVersion: SCHEMA_VERSION_V1,
      issuer: ISSUER,
      subjectId: 'operator-sub-1',
      accountAlias: WINTER_FEST_ACCOUNT,
      expectedAwsAccountId: EXPECTED_AWS_ACCOUNT_ID,
      roles: ['credit-guard:approver'],
      authTimeUtc: new Date((NOW_SEC - 60) * 1000).toISOString(),
      expiresAtUtc: new Date((NOW_SEC + 1800) * 1000).toISOString(),
      amr: [],
      tokenId: 'jti-1',
    };
    expect(() => VerifiedSessionClaimsSchema.parse(base)).toThrow(/amr/i);
    expect(() =>
      VerifiedSessionClaimsSchema.parse({ ...base, mfaAssurance: 'claim-amr' }),
    ).toThrow(/amr/i);

    const parsed = VerifiedSessionClaimsSchema.parse({
      ...base,
      mfaAssurance: 'pool-required-totp',
    });
    expect(parsed.amr).toEqual([]);
    expect(parsed.mfaAssurance).toBe('pool-required-totp');
  });

  it('amr present passes with claim-amr without calling AdminGetUser', async () => {
    const adminSpy = vi.fn(async () => ({
      enabled: true,
      preferredMfaSetting: 'SOFTWARE_TOKEN_MFA',
      userMfaSettingList: ['SOFTWARE_TOKEN_MFA'],
    }));
    const claims = await resolveAuthenticatedSessionClaims({
      event: {
        requestContext: {
          authorizer: {
            jwt: {
              claims: {
                iss: ISSUER,
                client_id: CLIENT_ID,
                sub: 'operator-sub-1',
                username: 'verified-pool-user',
                'cognito:groups': ['credit-guard:approver'],
                'cognito:amr': ['SOFTWARE_TOKEN_MFA'],
                auth_time: NOW_SEC - 60,
                exp: NOW_SEC + 1800,
                jti: 'jti-amr',
              },
            },
          },
        },
      },
      authConfig: { expectedIssuer: ISSUER, expectedAudience: CLIENT_ID, trustApiGatewayAuthorizer: true },
      expectedAccountAlias: WINTER_FEST_ACCOUNT,
      expectedAwsAccountId: EXPECTED_AWS_ACCOUNT_ID,
      serviceClock: () => NOW_UTC,
      cognitoUserPoolId: USER_POOL_ID,
      cognitoMfaClient: { adminGetUserMfaStatus: adminSpy },
    });
    expect(claims.mfaAssurance).toBe('claim-amr');
    expect(claims.amr).toEqual(['mfa']);
    expect(adminSpy).not.toHaveBeenCalled();
  });

  it('amr absent with enabled user + SOFTWARE_TOKEN_MFA passes as pool-required-totp using verified username, records mfaAssurance in audit chain, and never synthesizes amr', async () => {
    const adminSpy = vi.fn(async () => ({
      enabled: true,
      preferredMfaSetting: 'SOFTWARE_TOKEN_MFA',
      userMfaSettingList: ['SOFTWARE_TOKEN_MFA'],
    }));
    const { store, workers, proposal } = await setupWorkerFixture({
      cognitoMfaClient: { adminGetUserMfaStatus: adminSpy },
    });

    const approveOut = await workers.approvalEndpointHandler({
      action: 'approve',
      executionId: 'exec-mfa-1',
      proposal,
      // Attempted body spoof must be ignored; AdminGetUser must receive verified claim username.
      body: JSON.stringify({ action: 'approve', executionId: 'exec-mfa-1', username: 'attacker-spoof', proposal }),
      requestContext: {
        authorizer: {
          jwt: {
            claims: {
              iss: ISSUER,
              client_id: CLIENT_ID,
              token_use: 'access',
              sub: 'operator-sub-1',
              username: 'verified-pool-username',
              'cognito:groups': ['credit-guard:approver'],
              auth_time: NOW_SEC - 120,
              exp: NOW_SEC + 1800,
              jti: 'jti-no-amr',
            },
          },
        },
      },
    });
    expect(approveOut.accepted).toBe(true);
    expect(adminSpy).toHaveBeenCalledTimes(1);
    expect(adminSpy).toHaveBeenCalledWith({
      userPoolId: USER_POOL_ID,
      username: 'verified-pool-username',
    });

    const approvalRecord = await store.getApproval(proposal.proposalId);
    expect(approvalRecord?.mfaAssurance).toBe('pool-required-totp');

    const audits = await store.listAuditEntries();
    expect(audits.length).toBeGreaterThan(0);
    expect(audits[audits.length - 1]?.mfaAssurance).toBe('pool-required-totp');
    expect(verifyAuditChain(audits).valid).toBe(true);

    // Tampering with mfaAssurance invalidates the SHA-256 audit hash chain
    const tampered = audits.map((e, i) =>
      i === audits.length - 1 ? { ...e, mfaAssurance: 'claim-amr' as const } : e,
    );
    expect(verifyAuditChain(tampered).valid).toBe(false);

    // Same shared resolver works on dashboard server and leaves amr untouched ([])
    const resolvedForDashboard = await resolveAuthenticatedSessionClaims({
      event: {
        authorizationHeader: `Bearer ${signHs256({
          iss: ISSUER,
          client_id: CLIENT_ID,
          token_use: 'access',
          sub: 'operator-sub-1',
          username: 'verified-pool-username',
          'cognito:groups': ['credit-guard:approver'],
          auth_time: NOW_SEC - 120,
          exp: NOW_SEC + 1800,
          jti: 'jti-dash-no-amr',
        })}`,
      },
      authConfig: {
        expectedIssuer: ISSUER,
        expectedAudience: CLIENT_ID,
        hmacSha256Secret: HS256_SECRET,
        trustApiGatewayAuthorizer: false,
      },
      expectedAccountAlias: WINTER_FEST_ACCOUNT,
      expectedAwsAccountId: EXPECTED_AWS_ACCOUNT_ID,
      serviceClock: () => NOW_UTC,
      cognitoUserPoolId: USER_POOL_ID,
      cognitoMfaClient: { adminGetUserMfaStatus: adminSpy },
    });
    expect(resolvedForDashboard.mfaAssurance).toBe('pool-required-totp');
    expect(resolvedForDashboard.amr).toEqual([]);
  });

  it('denies when TOTP is missing, user is disabled, AdminGetUser throws, or amr is explicit non-MFA pwd', async () => {
    const noAmrClaims = {
      iss: ISSUER,
      client_id: CLIENT_ID,
      token_use: 'access',
      sub: 'operator-sub-1',
      username: 'verified-pool-user',
      'cognito:groups': ['credit-guard:approver'],
      auth_time: NOW_SEC - 60,
      exp: NOW_SEC + 1800,
      jti: 'jti-deny',
    };
    const common = {
      authConfig: { expectedIssuer: ISSUER, expectedAudience: CLIENT_ID, trustApiGatewayAuthorizer: true },
      expectedAccountAlias: WINTER_FEST_ACCOUNT,
      expectedAwsAccountId: EXPECTED_AWS_ACCOUNT_ID,
      serviceClock: () => NOW_UTC,
      cognitoUserPoolId: USER_POOL_ID,
    };

    // No TOTP enrolled
    await expect(
      resolveAuthenticatedSessionClaims({
        ...common,
        event: { requestContext: { authorizer: { jwt: { claims: noAmrClaims } } } },
        cognitoMfaClient: {
          adminGetUserMfaStatus: async () => ({
            enabled: true,
            preferredMfaSetting: 'SMS_MFA',
            userMfaSettingList: ['SMS_MFA'],
          }),
        },
      }),
    ).rejects.toThrow(/SOFTWARE_TOKEN_MFA/i);

    // User disabled even with TOTP
    await expect(
      resolveAuthenticatedSessionClaims({
        ...common,
        event: { requestContext: { authorizer: { jwt: { claims: noAmrClaims } } } },
        cognitoMfaClient: {
          adminGetUserMfaStatus: async () => ({
            enabled: false,
            preferredMfaSetting: 'SOFTWARE_TOKEN_MFA',
            userMfaSettingList: ['SOFTWARE_TOKEN_MFA'],
          }),
        },
      }),
    ).rejects.toThrow(/disabled/i);

    // AdminGetUser error fails closed
    await expect(
      resolveAuthenticatedSessionClaims({
        ...common,
        event: { requestContext: { authorizer: { jwt: { claims: noAmrClaims } } } },
        cognitoMfaClient: {
          adminGetUserMfaStatus: async () => {
            throw new Error('AccessDeniedException');
          },
        },
      }),
    ).rejects.toThrow(/failed closed/i);

    // Explicit non-MFA amr:['pwd'] denies without falling back to AdminGetUser
    const adminSpy = vi.fn(async () => ({
      enabled: true,
      preferredMfaSetting: 'SOFTWARE_TOKEN_MFA',
      userMfaSettingList: ['SOFTWARE_TOKEN_MFA'],
    }));
    await expect(
      resolveAuthenticatedSessionClaims({
        ...common,
        event: { requestContext: { authorizer: { jwt: { claims: { ...noAmrClaims, amr: ['pwd'] } } } } },
        cognitoMfaClient: { adminGetUserMfaStatus: adminSpy },
      }),
    ).rejects.toThrow(/lacks MFA assurance/i);
    expect(adminSpy).not.toHaveBeenCalled();

    // Spoofed custom JWT claim or request body `mfaAssurance: 'pool-required-totp'` is ignored
    const failingAdminSpy = vi.fn(async () => {
      throw new Error('AccessDeniedException');
    });
    await expect(
      resolveAuthenticatedSessionClaims({
        ...common,
        event: {
          body: JSON.stringify({ mfaAssurance: 'pool-required-totp', username: 'attacker-spoof' }),
          requestContext: {
            authorizer: {
              jwt: {
                claims: {
                  ...noAmrClaims,
                  mfaAssurance: 'pool-required-totp',
                  'custom:mfaAssurance': 'pool-required-totp',
                },
              },
            },
          },
        },
        cognitoMfaClient: { adminGetUserMfaStatus: failingAdminSpy },
      }),
    ).rejects.toThrow(/failed closed/i);
    expect(failingAdminSpy).toHaveBeenCalledTimes(1);
    expect(failingAdminSpy).toHaveBeenCalledWith({
      userPoolId: USER_POOL_ID,
      username: 'verified-pool-user',
    });

    // Without AdminGetUser configured, spoofed mfaAssurance claim still denies
    await expect(
      resolveAuthenticatedSessionClaims({
        ...common,
        event: {
          body: JSON.stringify({ mfaAssurance: 'pool-required-totp' }),
          requestContext: {
            authorizer: {
              jwt: {
                claims: {
                  ...noAmrClaims,
                  mfaAssurance: 'pool-required-totp',
                },
              },
            },
          },
        },
      }),
    ).rejects.toThrow(/not configured/i);
  });

  it('enforces shorter auth_time recency (5m) on approve/undo than viewing (15m) on dashboard and denies stale auth_time', async () => {
    const adminClient: CognitoAdminUserMfaClient = {
      adminGetUserMfaStatus: async () => ({
        enabled: true,
        preferredMfaSetting: 'SOFTWARE_TOKEN_MFA',
        userMfaSettingList: ['SOFTWARE_TOKEN_MFA'],
      }),
    };
    const sixMinAgo = NOW_SEC - 6 * 60;
    const sixteenMinAgo = NOW_SEC - 16 * 60;

    const initialState = createInitialDashboardState({
      accountAlias: WINTER_FEST_ACCOUNT,
      region: WINTER_FEST_REGION,
      issuer: ISSUER,
      audience: CLIENT_ID,
      provenance: 'aws-live',
    });
    const srv = createDashboardHttpServer({
      initialState,
      authConfig: { expectedIssuer: ISSUER, expectedAudience: CLIENT_ID, trustApiGatewayAuthorizer: true },
      expectedAccountAlias: WINTER_FEST_ACCOUNT,
      expectedAwsAccountId: EXPECTED_AWS_ACCOUNT_ID,
      cognitoUserPoolId: USER_POOL_ID,
      cognitoMfaClient: adminClient,
      serviceClock: () => NOW_UTC,
      verifyBrowserToken: async (tok) => JSON.parse(Buffer.from(tok, 'base64url').toString('utf8')),
      approvalHandler: async () => ({ accepted: true }),
    });
    await new Promise<void>((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(srv.server.address() as AddressInfo).port}`;
    try {
      const makeTok = (authTime: number) =>
        Buffer.from(
          JSON.stringify({
            iss: ISSUER,
            client_id: CLIENT_ID,
            token_use: 'access',
            sub: 'operator-sub-1',
            username: 'verified-pool-user',
            'cognito:groups': ['credit-guard:approver'],
            auth_time: authTime,
            exp: NOW_SEC + 1800,
            jti: `jti-${authTime}`,
          }),
        ).toString('base64url');

      // 6 min old: allowed for /api/session (15m view window) with honest mfaAssurance label
      const viewOk = await fetch(`${base}/api/session`, {
        method: 'POST',
        headers: { authorization: `Bearer ${makeTok(sixMinAgo)}` },
      });
      expect(viewOk.status).toBe(200);
      const sessionJson = (await viewOk.json()) as { mfaAssurance?: string };
      expect(sessionJson.mfaAssurance).toBe('pool-required-totp');

      // 6 min old: DENIED on POST /v1/approvals (5m action window)
      const actionStale = await fetch(`${base}/v1/approvals`, {
        method: 'POST',
        headers: { authorization: `Bearer ${makeTok(sixMinAgo)}`, 'content-type': 'application/json' },
        body: '{}',
      });
      expect(actionStale.status).toBe(401);

      // 16 min old: DENIED even for viewing
      const viewStale = await fetch(`${base}/api/session`, {
        method: 'POST',
        headers: { authorization: `Bearer ${makeTok(sixteenMinAgo)}` },
      });
      expect(viewStale.status).toBe(401);
    } finally {
      await new Promise<void>((resolve, reject) => srv.server.close((e) => (e ? reject(e) : resolve())));
    }

    // Also confirm deployed approvalEndpointHandler enforces 5m action window
    const { workers, proposal } = await setupWorkerFixture({ cognitoMfaClient: adminClient });
    await expect(
      workers.approvalEndpointHandler({
        action: 'approve',
        executionId: 'exec-mfa-1',
        proposal,
        requestContext: {
          authorizer: {
            jwt: {
              claims: {
                iss: ISSUER,
                client_id: CLIENT_ID,
                token_use: 'access',
                sub: 'operator-sub-1',
                username: 'verified-pool-user',
                'cognito:groups': ['credit-guard:approver'],
                auth_time: sixMinAgo,
                exp: NOW_SEC + 1800,
                jti: 'jti-worker-stale',
              },
            },
          },
        },
      }),
    ).rejects.toThrow(/recency window/i);
  });

  it('rejects wrong pool scope in createAwsSdkCognitoAdminUserMfaClient and scopes IAM AdminGetUser to pool ARN only', () => {
    expect(() =>
      createAwsSdkCognitoAdminUserMfaClient({
        region: 'us-east-1',
        expectedAwsAccountId: EXPECTED_AWS_ACCOUNT_ID,
        userPoolId: 'us-west-2_WrongPool',
      }),
    ).toThrow(/does not match the configured region/i);

    const template = synthCreditGuardS02ResponseTemplate({
      accountAlias: WINTER_FEST_ACCOUNT,
      expectedAwsAccountId: EXPECTED_AWS_ACCOUNT_ID,
      region: WINTER_FEST_REGION,
    });
    const serialized = JSON.stringify(template);
    expect(serialized).toContain('cognito-idp:AdminGetUser');
    expect(serialized).not.toContain('aws.cognito.signin.user.admin');
    expect(serialized).toContain('CREDIT_GUARD_COGNITO_USER_POOL_ID');

    const resources = (template['Resources'] ?? {}) as Record<
      string,
      { Type?: string; Properties?: Record<string, unknown> }
    >;
    const adminStatements = Object.values(resources)
      .filter((r) => r.Type === 'AWS::IAM::Policy')
      .flatMap((r) => {
        const doc = r.Properties?.['PolicyDocument'] as
          | { Statement?: Array<{ Sid?: string; Action?: string | string[]; Resource?: unknown }> }
          | undefined;
        return doc?.Statement ?? [];
      })
      .filter((s) => s.Sid === 'AdminGetUserMfaAssuranceOnOperatorPoolOnly');

    expect(adminStatements).toHaveLength(1);
    expect(adminStatements[0]?.Action).toBe('cognito-idp:AdminGetUser');
    expect(adminStatements[0]?.Resource).not.toBe('*');
    expect(JSON.stringify(adminStatements[0]?.Resource)).toContain('OperatorIdentityPool');
  });
});
