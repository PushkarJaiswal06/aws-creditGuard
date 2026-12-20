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
  isBedrockStore,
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
  // The local console reads a stack-resources file; the hosted console gets the same list inline.
  const guardCostResourcesFile = env['CREDIT_GUARD_GUARD_COST_RESOURCES_FILE'];
  const guardCostResourcesJson = env['CREDIT_GUARD_GUARD_COST_RESOURCES_JSON'];
  let guardCostCache: { atMs: number; report: unknown } | null = null;
  const guardCostProvider = guardCostResourcesFile || guardCostResourcesJson
    ? async () => {
        const nowMs = Date.now();
        if (guardCostCache && nowMs - guardCostCache.atMs < 5 * 60_000) return guardCostCache.report;
        const resources = resourcesFromStack(
          JSON.parse(guardCostResourcesJson ?? readFileSync(guardCostResourcesFile!, 'utf8')),
        );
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

  const bedrockProvider = isBedrockStore(store)
    ? async () => {
        const [view, alerts] = await Promise.all([
          store.getBedrockSpendView(accountAlias, region),
          store.listBedrockAlerts(accountAlias, region),
        ]);
        return { view, alerts };
      }
    : undefined;

  const maskInstance = (id: string) => (id.length > 10 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id);
  const ec2Provider = isEc2Store(store)
    ? async () => {
        const [views, cases, fleet] = await Promise.all([
          store.listEc2InventoryViews(accountAlias, region),
          store.listEc2Cases(accountAlias, region),
          store.getTrustedFleetRegistry ? store.getTrustedFleetRegistry(accountAlias, region).catch(() => null) : null,
        ]);
        return {
          coverage: {
            region,
            // The primary target is always swept; the fleet registry lists the others.
            lambdaTargets: fleet ? Math.max(fleet.targets.length, 1) : 1,
            lambdaCap: 20,
            ec2Instances: views.length,
            ec2SweepCap: 20,
          },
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

  // Operator writes (guardrail edits, display settings) go through the JWT-protected API by
  // default, where a scoped worker re-checks the actor; the console's own AWS role stays
  // read-only. CREDIT_GUARD_OPERATOR_WRITES=direct keeps the old local-only direct write.
  const operatorWritesDirect = env['CREDIT_GUARD_OPERATOR_WRITES'] === 'direct';
  const postOperatorWrite = async (
    authorizationHeader: string | undefined,
    body: Record<string, unknown>,
  ): Promise<{ accepted: boolean; reason: string; changes: readonly string[]; [k: string]: unknown }> => {
    if (!authorizationHeader) {
      return { accepted: false, reason: 'Sign in again: the operator token is missing.', changes: [] };
    }
    const res = await fetch(apiEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: authorizationHeader },
      body: JSON.stringify(body),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const accepted = res.ok && json['accepted'] === true;
    const reason =
      typeof json['reason'] === 'string'
        ? json['reason']
        : typeof json['error'] === 'string'
          ? json['error']
          : accepted
            ? 'Saved'
            : `Operator API returned HTTP ${res.status}`;
    return {
      ...json,
      accepted,
      reason,
      changes: Array.isArray(json['changes']) ? (json['changes'] as string[]) : [],
    };
  };
  const actorIdFromScope = (scopeKey: string) => scopeKey.slice(scopeKey.indexOf('::') + 2);
  const settingsPersistence = {
    async loadOnboarding(scopeKey: string) {
      if (!store.getOperatorSettings) return null;
      const saved = await store.getOperatorSettings(accountAlias, actorIdFromScope(scopeKey)).catch(() => null);
      if (!saved) return null;
      return {
        accountMode: saved.accountMode,
        monthlyBudgetUsd: saved.monthlyBudgetUsd,
        monitoredRegions: saved.monitoredRegions,
        ...(saved.notificationContact ? { notificationContact: saved.notificationContact } : {}),
      };
    },
    async saveOnboarding(
      scopeKey: string,
      profile: { accountMode: 'free' | 'paid'; monthlyBudgetUsd: number | null; monitoredRegions?: readonly string[]; notificationContact?: string },
      context?: { readonly authorizationHeader?: string },
    ) {
      const settings = {
        accountMode: profile.accountMode,
        monthlyBudgetUsd: profile.monthlyBudgetUsd,
        monitoredRegions: profile.monitoredRegions ?? [region],
        notificationContact: profile.notificationContact ?? null,
      };
      if (operatorWritesDirect) {
        await store.putOperatorSettings?.({
          schemaVersion: '1.0.0',
          accountAlias,
          actorId: actorIdFromScope(scopeKey),
          ...settings,
          monitoredRegions: [...settings.monitoredRegions],
          updatedAtUtc: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
        });
        return;
      }
      const result = await postOperatorWrite(context?.authorizationHeader, { kind: 'settings', settings });
      if (!result.accepted) throw new Error(`Settings were not saved: ${result.reason}`);
    },
  };

  return createDashboardHttpServer({
    ...(guardCostProvider ? { guardCostProvider } : {}),
    ...(ec2Provider ? { ec2Provider } : {}),
    ...(bedrockProvider ? { bedrockProvider } : {}),
    settingsPersistence,
    intentGuardrailHandler: ({ claims, change, authorizationHeader }) =>
      operatorWritesDirect
        ? writeConservativeIntentChange({
            store,
            accountAlias,
            region,
            resourceId,
            change,
            actorId: claims.subjectId,
            actorRoles: claims.roles,
            nowUtc: new Date().toISOString(),
          })
        : postOperatorWrite(authorizationHeader, { kind: 'guardrail', change }),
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
