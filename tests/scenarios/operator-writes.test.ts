import { describe, expect, it } from 'vitest';
import { SCHEMA_VERSION_V1, type ResponseControlState } from '@credit-guard/contracts';
import {
  PRICE_CATALOG_V1,
  REHEARSAL_LAMBDA_ID,
  WINTER_FEST_ACCOUNT,
  WINTER_FEST_REGION,
  buildRehearsalWorkloadIntent,
} from '@credit-guard/estimator';
import {
  InMemoryDynamoDbResponseStore,
  SimulatedAwsLambdaTarget,
  buildDefaultCedarPolicySet,
  createS02WorkerHandlers,
  normalizeApprovalHttpEvent,
  type OperatorWritePayload,
} from '@credit-guard/response';
import { synthCreditGuardS02ResponseTemplate } from '../../infra/src/index.js';
// @ts-expect-error plain ESM script without type declarations
import { buildConsoleTemplate, CONSOLE_DENIED_WRITE_ACTIONS } from '../../scripts/console-template.mjs';

// Hosted-console parity (Dec 20): guardrail edits and display settings are written by a scoped
// worker behind the JWT + MFA approval endpoint, never by the internet-facing console role.

const ACCOUNT_ID = '111122223333';
const ISSUER = 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_ExamplePool1';
const CLIENT_ID = 'exampleclient123';
const NOW_UTC = '2026-12-20T12:00:00Z';
const NOW_SEC = Math.floor(Date.parse(NOW_UTC) / 1000);

async function fixture() {
  const store = new InMemoryDynamoDbResponseStore();
  await store.putTrustedPriceCatalog(PRICE_CATALOG_V1);
  await store.putTrustedWorkloadIntent(
    buildRehearsalWorkloadIntent({ referenceUtc: NOW_UTC, protectionStatus: 'opted-in', resourceId: REHEARSAL_LAMBDA_ID }),
  );
  const control: ResponseControlState = {
    schemaVersion: SCHEMA_VERSION_V1,
    accountAlias: WINTER_FEST_ACCOUNT,
    expectedAwsAccountId: ACCOUNT_ID,
    region: WINTER_FEST_REGION,
    resourceId: REHEARSAL_LAMBDA_ID,
    protectionStatus: 'opted-in',
    globalPause: false,
    dryRun: true,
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
  await store.putTrustedControlState(control);
  await store.putTrustedActorIdentity({
    actorId: 'operator-sub-1',
    actorType: 'human-operator',
    accountAlias: WINTER_FEST_ACCOUNT,
    expectedAwsAccountId: ACCOUNT_ID,
    roles: ['credit-guard:approver', 'credit-guard:undo-operator'],
    authenticatedAtUtc: new Date((NOW_SEC - 120) * 1000).toISOString(),
    sessionExpiresAtUtc: new Date((NOW_SEC + 3600) * 1000).toISOString(),
    mfaVerified: true,
  });
  const base = {
    store,
    lambdaClient: new SimulatedAwsLambdaTarget({ functionName: REHEARSAL_LAMBDA_ID, initialReservedConcurrentExecutions: null }),
    callbackClient: { async sendTaskSuccess() {}, async sendTaskFailure() {} },
    authConfig: { expectedIssuer: ISSUER, expectedAudience: CLIENT_ID, hmacSha256Secret: 'unused', trustApiGatewayAuthorizer: true },
    serviceClock: () => NOW_UTC,
    accountAlias: WINTER_FEST_ACCOUNT,
    expectedAwsAccountId: ACCOUNT_ID,
    region: WINTER_FEST_REGION,
    mutationsEnabled: false,
    investigatorConfig: { defaultResourceId: REHEARSAL_LAMBDA_ID },
  };
  const writer = createS02WorkerHandlers(base);
  const forwarded: OperatorWritePayload[] = [];
  const endpoint = createS02WorkerHandlers({
    ...base,
    operatorWrite: {
      invoke: async (payload) => {
        forwarded.push(payload);
        return writer.operatorWriteHandler(payload);
      },
    },
  });
  return { store, writer, endpoint, forwarded };
}

function apiEvent(body: Record<string, unknown>, claims: Record<string, unknown> = {}) {
  return {
    body: JSON.stringify(body),
    requestContext: {
      authorizer: {
        jwt: {
          claims: {
            iss: ISSUER,
            client_id: CLIENT_ID,
            token_use: 'access',
            sub: 'operator-sub-1',
            'cognito:groups': ['credit-guard:approver'],
            amr: ['mfa'],
            auth_time: NOW_SEC - 60,
            exp: NOW_SEC + 1800,
            jti: 'jti-operator-write',
            ...claims,
          },
        },
      },
    },
  };
}

describe('Hosted console writes through the scoped operator-write worker', () => {
  it('routes a guardrail edit with the authenticated actor, ignoring any actor in the body', async () => {
    const { store, endpoint, forwarded } = await fixture();
    const out = (await endpoint.approvalEndpointHandler(
      apiEvent({ kind: 'guardrail', actorId: 'attacker', change: { markProtected: true } }),
    )) as Record<string, unknown>;
    expect(out['accepted']).toBe(true);
    expect(out['outcome']).toBe('operator-write-accepted');
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]!.actorId).toBe('operator-sub-1');
    const intent = await store.getTrustedWorkloadIntent(WINTER_FEST_ACCOUNT, WINTER_FEST_REGION, REHEARSAL_LAMBDA_ID);
    expect(intent?.protectionStatus).toBe('protected');
    expect(intent?.updatedBy).toBe('operator-sub-1');
  });

  it('refuses loosening guardrail edits and untrusted actors', async () => {
    const { writer, endpoint } = await fixture();
    const loosen = (await endpoint.approvalEndpointHandler(
      apiEvent({ kind: 'guardrail', change: { protectionStatus: 'opted-in' } }),
    )) as Record<string, unknown>;
    expect(loosen['accepted']).toBe(false);
    expect(loosen['outcome']).toBe('operator-write-refused');
    const stranger = await writer.operatorWriteHandler({ kind: 'guardrail', actorId: 'not-a-known-operator', change: { markProtected: true } });
    expect(stranger.accepted).toBe(false);
    expect(stranger.reason).toMatch(/not a trusted operator/);
  });

  it('rejects an unauthenticated or wrong-audience request before anything is forwarded', async () => {
    const { endpoint, forwarded } = await fixture();
    await expect(
      endpoint.approvalEndpointHandler({ body: JSON.stringify({ kind: 'settings', settings: { accountMode: 'paid' } }) }),
    ).rejects.toThrow();
    await expect(
      endpoint.approvalEndpointHandler(apiEvent({ kind: 'settings', settings: { accountMode: 'paid' } }, { client_id: 'someone-else' })),
    ).rejects.toThrow();
    expect(forwarded).toHaveLength(0);
  });

  it('saves display settings per operator and validates them', async () => {
    const { store, endpoint } = await fixture();
    const saved = (await endpoint.approvalEndpointHandler(
      apiEvent({ kind: 'settings', settings: { accountMode: 'paid', monthlyBudgetUsd: 25, monitoredRegions: ['us-east-1'], notificationContact: 'ops@example.com' } }),
    )) as Record<string, unknown>;
    expect(saved['accepted']).toBe(true);
    const read = await store.getOperatorSettings(WINTER_FEST_ACCOUNT, 'operator-sub-1');
    expect(read).toMatchObject({ accountMode: 'paid', monthlyBudgetUsd: 25, monitoredRegions: ['us-east-1'] });
    const bad = (await endpoint.approvalEndpointHandler(
      apiEvent({ kind: 'settings', settings: { accountMode: 'enterprise' } }),
    )) as Record<string, unknown>;
    expect(bad['accepted']).toBe(false);
    expect((await store.getOperatorSettings(WINTER_FEST_ACCOUNT, 'operator-sub-1'))?.accountMode).toBe('paid');
  });

  it('keeps forged identity fields out of operator writes', () => {
    expect(() =>
      normalizeApprovalHttpEvent({ body: JSON.stringify({ kind: 'guardrail', sessionClaims: { sub: 'x' }, change: {} }) }),
    ).toThrow(/must not supply sessionClaims/);
    const n = normalizeApprovalHttpEvent({ body: JSON.stringify({ kind: 'settings', settings: 'not-an-object' }) });
    expect(n.operatorWrite).toEqual({ kind: 'settings', settings: {} });
  });
});

describe('IAM for hosted-console writes', () => {
  const template = synthCreditGuardS02ResponseTemplate({ accountAlias: 'ops-pilot', expectedAwsAccountId: ACCOUNT_ID, region: 'us-east-1' });
  const resources = (template['Resources'] ?? {}) as Record<string, { Type?: string; Properties?: Record<string, unknown> }>;
  type Stmt = { Sid?: string; Effect: string; Action: string | string[]; Condition?: Record<string, Record<string, unknown>> };
  const policyFor = (rolePrefix: string): Stmt[] =>
    Object.values(resources)
      .filter((r) => r.Type === 'AWS::IAM::Policy')
      .filter((r) => JSON.stringify(r.Properties?.['Roles'] ?? []).includes(rolePrefix))
      .flatMap((r) => ((r.Properties?.['PolicyDocument'] as { Statement: Stmt[] }).Statement));
  const actions = (s: Stmt) => (Array.isArray(s.Action) ? s.Action : [s.Action]);
  const leadingKeys = (s: Stmt) => (s.Condition?.['ForAllValues:StringLike']?.['dynamodb:LeadingKeys'] ?? []) as string[];

  it('lets the operator-write role put only INTENT# and SETTINGS#', () => {
    const stmts = policyFor('OperatorWriteRole');
    const puts = stmts.filter((s) => s.Effect === 'Allow' && actions(s).some((a) => a.startsWith('dynamodb:') && a !== 'dynamodb:GetItem'));
    expect(puts.length).toBeGreaterThan(0);
    for (const s of puts) {
      expect(actions(s)).toEqual(['dynamodb:PutItem']);
      expect(leadingKeys(s).sort()).toEqual(['INTENT#*', 'SETTINGS#*']);
    }
    expect(stmts.some((s) => s.Effect === 'Deny' && actions(s).includes('lambda:PutFunctionConcurrency'))).toBe(true);
  });

  it('keeps the approval role off INTENT#/CONTROL# and lets it invoke only the operator-write worker', () => {
    const stmts = policyFor('ApprovalCallbackRole');
    for (const s of stmts.filter((x) => x.Effect === 'Allow' && actions(x).includes('dynamodb:PutItem'))) {
      expect(leadingKeys(s)).not.toContain('INTENT#*');
      expect(leadingKeys(s)).not.toContain('CONTROL#*');
      expect(leadingKeys(s)).not.toContain('SETTINGS#*');
    }
    expect(stmts.some((s) => s.Sid === 'InvokeOperatorWriteWorkerOnly')).toBe(true);
  });

  it('gives the hosted console read-only telemetry for Guard cost and still denies every write', () => {
    const base = {
      alias: 'ops-pilot', accountId: ACCOUNT_ID, region: 'us-east-1', tableName: 'tbl', userPoolId: 'us-east-1_Pool',
      issuer: ISSUER, clientId: CLIENT_ID, approvalApiUrl: 'https://api.example.com', cognitoDomain: 'https://login.example.com',
      targetResourceId: 'lambda:fn', codeBucket: 'b', codeKey: 'k.zip',
    };
    const plain = buildConsoleTemplate(base);
    const plainStmts = plain.Resources.ConsoleRole.Properties.Policies[0].PolicyDocument.Statement as Stmt[];
    expect(plainStmts.some((s) => s.Sid === 'ReadGuardTelemetry')).toBe(false);

    const sm = `arn:aws:states:us-east-1:${ACCOUNT_ID}:stateMachine:cg-sm`;
    const withCost = buildConsoleTemplate({
      ...base,
      guardCostResources: [
        { LogicalResourceId: 'Sm', PhysicalResourceId: sm, ResourceType: 'AWS::StepFunctions::StateMachine' },
        { LogicalResourceId: 'Fn', PhysicalResourceId: 'cg-fn', ResourceType: 'AWS::Lambda::Function' },
      ],
    });
    const stmts = withCost.Resources.ConsoleRole.Properties.Policies[0].PolicyDocument.Statement as Stmt[];
    const allowed = stmts.filter((s) => s.Effect === 'Allow').flatMap(actions);
    expect(allowed.every((a) => /^(dynamodb:(GetItem|Query)|cognito-idp:AdminGetUser|cloudwatch:GetMetric(Data|Statistics)|states:(ListExecutions|GetExecutionHistory))$/.test(a))).toBe(true);
    const deny = stmts.find((s) => s.Sid === 'DenyAllWrites')!;
    expect(actions(deny)).toEqual(CONSOLE_DENIED_WRITE_ACTIONS);
    expect(actions(deny)).toContain('dynamodb:PutItem');
    expect(JSON.parse(withCost.Resources.ConsoleFunction.Properties.Environment.Variables.CREDIT_GUARD_GUARD_COST_RESOURCES_JSON)).toHaveLength(2);
    expect(() =>
      buildConsoleTemplate({ ...base, guardCostResources: [{ LogicalResourceId: 'Sm', PhysicalResourceId: 'arn:aws:states:us-east-1:999999999999:stateMachine:x', ResourceType: 'AWS::StepFunctions::StateMachine' }] }),
    ).toThrow(/this account/);
  });
});
