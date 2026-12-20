import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { createAwsSdkCloudWatchClient } from '@credit-guard/collectors';
import {
  collectGuardOperatingCost,
  createSfnTransitionCounter,
  resourcesFromStack,
  writeConservativeIntentChange,
  createAwsSdkCognitoAdminUserMfaClient,
  createAwsSdkDynamoDbResponseStore,
  extractCognitoUserPoolIdFromIssuer,
  isEc2Store,
} from '@credit-guard/response';
import { createInitialDashboardState } from './dashboard-model.js';
import { createDurableDashboardStateProvider } from './durable-state-provider.js';
import { createDashboardHttpServer } from './server.js';
import { createCognitoBrowserTokenVerifier } from './cognito-jwt.js';

/**
 * Real AWS-backed operator dashboard server launcher.
 * Completely distinct from the loopback demo simulator (`cli.ts`):
 * - Refuses to start without explicit real account, Cognito, DynamoDB, and API Gateway env vars.
 * - Never embeds HS256 demo secrets, fixture incidents, demo reserves, or taskTokens.
 * - Proxies authenticated POST `/v1/approvals` requests verbatim to the deployed API Gateway.
 */
export function buildLiveDashboardServerFromEnv(env: NodeJS.ProcessEnv = process.env) {
  const accountAlias = env['CREDIT_GUARD_ACCOUNT_ALIAS'] ?? '';
  const expectedAwsAccountId = env['CREDIT_GUARD_EXPECTED_ACCOUNT_ID'] ?? '';
  const region = env['CREDIT_GUARD_REGION'] ?? '';
  const tableName = env['CREDIT_GUARD_RESPONSE_TABLE'] ?? '';
  const resourceId = env['CREDIT_GUARD_TARGET_RESOURCE_ID'] ?? '';
  const expectedIssuer = env['CREDIT_GUARD_AUTH_ISSUER'] ?? '';
  const expectedAudience = env['CREDIT_GUARD_AUTH_AUDIENCE'] ?? '';
  const approvalApiUrl = env['CREDIT_GUARD_APPROVAL_API_URL'] ?? '';
  const cognitoDomain = env['CREDIT_GUARD_COGNITO_DOMAIN'];
  const cognitoRedirectUri = env['CREDIT_GUARD_COGNITO_REDIRECT_URI'];
  const allowedOriginsRaw = env['CREDIT_GUARD_ALLOWED_ORIGINS'] ?? '';
  const allowedOrigins = allowedOriginsRaw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  if (
    !accountAlias ||
    !/^\d{12}$/.test(expectedAwsAccountId) ||
    !region ||
    !tableName ||
    !resourceId ||
    !expectedIssuer ||
    !expectedAudience ||
    !approvalApiUrl
  ) {
    throw new Error(
      'Missing required live dashboard env vars: CREDIT_GUARD_ACCOUNT_ALIAS, CREDIT_GUARD_EXPECTED_ACCOUNT_ID, CREDIT_GUARD_REGION, CREDIT_GUARD_RESPONSE_TABLE, CREDIT_GUARD_TARGET_RESOURCE_ID, CREDIT_GUARD_AUTH_ISSUER, CREDIT_GUARD_AUTH_AUDIENCE, CREDIT_GUARD_APPROVAL_API_URL',
    );
  }

  const store = createAwsSdkDynamoDbResponseStore({
    tableName,
    region,
    expectedAwsAccountId,
  });
  const stateProvider = createDurableDashboardStateProvider({
    store,
    accountAlias,
    region,
    resourceId,
  });
  const initialState = createInitialDashboardState({
    accountAlias,
    region,
    issuer: expectedIssuer,
    audience: expectedAudience,
    provenance: 'aws-live',
  });

  const apiEndpoint = `${approvalApiUrl.replace(/\/$/, '')}/v1/approvals`;
  const cognitoUserPoolId =
    env['CREDIT_GUARD_COGNITO_USER_POOL_ID'] ||
    extractCognitoUserPoolIdFromIssuer(expectedIssuer, region) ||
    '';

  // FR-26: optional live Guard operating cost over the trailing 24 h, cached 5 min.
  const guardCostResourcesFile = env['CREDIT_GUARD_GUARD_COST_RESOURCES_FILE'];
  let guardCostCache: { atMs: number; report: unknown } | null = null;
  const guardCostProvider = guardCostResourcesFile
    ? async () => {
        const nowMs = Date.now();
        if (guardCostCache && nowMs - guardCostCache.atMs < 5 * 60_000) return guardCostCache.report;
        const resources = resourcesFromStack(JSON.parse(readFileSync(guardCostResourcesFile, 'utf8')));
        const report = await collectGuardOperatingCost({
          metricsClient: createAwsSdkCloudWatchClient({ region, expectedAwsAccountId }),
          resources,
          windowStartUtc: new Date(nowMs - 24 * 3_600_000).toISOString(),
          windowEndUtc: new Date(nowMs).toISOString(),
          targetMonthlyUsd: Number(env['CREDIT_GUARD_GUARD_COST_TARGET_USD'] ?? 5),
          ...(resources.stateMachineArn ? { transitionCounter: createSfnTransitionCounter(region) } : {}),
        });
        guardCostCache = { atMs: nowMs, report };
        return report;
      }
    : undefined;

  const maskInstance = (id: string) => (id.length > 10 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id);
  const ec2Provider = isEc2Store(store)
    ? async () => {
        const [views, cases] = await Promise.all([
          store.listEc2InventoryViews(accountAlias, region),
          store.listEc2Cases(accountAlias, region),
        ]);
        return {
          views: views.map(({ instanceId, ...rest }) => ({ ...rest, instanceRef: maskInstance(instanceId) })),
          cases: cases
            .slice(-20)
            .reverse()
            .map(({ instanceId, assessment, ...rest }) => ({
              ...rest,
              instanceRef: maskInstance(instanceId),
              explanation: assessment.explanation,
              evidence: assessment.evidence.map((e) => ({ evidenceId: e.evidenceId, kind: e.kind, summary: e.summary })),
              runningHourlyUsd: assessment.inventoryItem.totalHourlyRunningUsd.displayUsd,
              residualHourlyUsd: assessment.inventoryItem.residualHourlyStoppedUsd.displayUsd,
              proposal: assessment.proposal
                ? {
                    proposalDigest: assessment.proposal.proposalDigest,
                    expiresAtUtc: assessment.proposal.expiresAtUtc,
                    horizonHours: assessment.proposal.expectedEffects.horizonHours,
                    estimatedAvoidableUsd: assessment.proposal.expectedEffects.estimatedAvoidableCostUsd.displayUsd,
                    residualChargesNote: assessment.proposal.expectedEffects.residualChargesNote,
                    undoLimitsNote: assessment.proposal.expectedEffects.undoLimitsNote,
                  }
                : null,
            })),
        };
      }
    : undefined;

  return createDashboardHttpServer({
    ...(guardCostProvider ? { guardCostProvider } : {}),
    ...(ec2Provider ? { ec2Provider } : {}),
    intentGuardrailHandler: ({ claims, change }) =>
      writeConservativeIntentChange({
        store,
        accountAlias,
        region,
        resourceId,
        change,
        actorId: claims.subjectId,
        actorRoles: claims.roles,
        nowUtc: new Date().toISOString(),
      }),
    initialState,
    verifyBrowserToken: createCognitoBrowserTokenVerifier({
      issuer: expectedIssuer,
      clientId: expectedAudience,
      region,
    }),
    ...(cognitoUserPoolId
      ? {
          cognitoUserPoolId,
          cognitoMfaClient: createAwsSdkCognitoAdminUserMfaClient({
            region,
            expectedAwsAccountId,
            userPoolId: cognitoUserPoolId,
          }),
        }
      : {}),
    authConfig: {
      expectedIssuer,
      expectedAudience,
      trustApiGatewayAuthorizer: true,
    },
    expectedAccountAlias: accountAlias,
    expectedAwsAccountId,
    simulatorLoopbackOnly: false,
    devDiagnostics: env['CREDIT_GUARD_AUTH_DIAGNOSTICS'] === 'true',
    ...(env['CREDIT_GUARD_WEB_DIST_DIR'] ? { webDistDir: env['CREDIT_GUARD_WEB_DIST_DIR'] } : {}),
    ...(allowedOrigins.length > 0 ? { allowedOrigins } : {}),
    ...(cognitoDomain ? { cognitoDomain } : {}),
    ...(cognitoRedirectUri ? { cognitoRedirectUri } : {}),
    stateProvider,
    approvalHandler: async (ev) => {
      const authHeader = ev.authorizationHeader ?? ev.headers?.['authorization'];
      if (!authHeader) {
        throw new Error('Missing verified operator Authorization header');
      }
      const res = await fetch(apiEndpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: authHeader,
        },
        body: ev.body ?? '{}',
      });
      const json = (await res.json()) as unknown;
      if (!res.ok) {
        throw new Error(
          typeof json === 'object' && json !== null && 'error' in json
            ? String((json as { error: unknown }).error)
            : `Approval API returned HTTP ${res.status}`,
        );
      }
      return json;
    },
  });
}

const entryArg = process.argv[1]?.replace(/\\/g, '/') ?? '';
if (entryArg.endsWith('/live-cli.js') || entryArg.endsWith('/live-cli.ts')) {
  const port = Number(process.env['PORT'] ?? 4174);
  const host = process.env['HOST'] ?? '127.0.0.1';
  const { server } = buildLiveDashboardServerFromEnv();
  server.listen(port, host, () => {
    const addr = server.address() as AddressInfo;
    console.log(
      `Credit Guard LIVE Dashboard listening on http://${host}:${addr.port} (provenance=aws-live, mutations=gated-by-executor)`,
    );
  });
}
