import type { AddressInfo } from 'node:net';
import { SCHEMA_VERSION_V1, type ResponseControlState } from '@credit-guard/contracts';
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
  createS02WorkerHandlers,
} from '@credit-guard/response';
import { createInitialDashboardState } from './dashboard-model.js';
import { createDashboardHttpServer } from './server.js';

export interface DemoDashboardContext {
  readonly server: ReturnType<typeof createDashboardHttpServer>['server'];
  readonly getState: ReturnType<typeof createDashboardHttpServer>['getState'];
  readonly executionId: string;
  readonly store: InMemoryDynamoDbResponseStore;
  readonly issuer: string;
  readonly audience: string;
  readonly hmacSha256Secret: string;
}

/**
 * Builds an authenticated local operator dashboard server backed by the seeded
 * Winter Hacks replay, InMemoryDynamoDbResponseStore, and S02 workers with
 * mutations disabled by default.
 */
export async function buildDemoDashboardServer(params?: {
  readonly expectedAwsAccountId?: string;
  readonly hmacSha256Secret?: string;
}): Promise<DemoDashboardContext> {
  const expectedAwsAccountId = params?.expectedAwsAccountId ?? '111122223333';
  const issuer = 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_localdemo';
  const audience = 'credit-guard-local-dashboard';
  const hmacSha256Secret =
    params?.hmacSha256Secret ??
    process.env['CREDIT_GUARD_DASHBOARD_HMAC_SECRET'] ??
    'local-demo-ephemeral-hs256-secret';

  const fullReplay = runLocalReplay();
  const replay = fullReplay.run2PostRehearsal;
  const executionId = 'exec-dashboard-demo-1';
  const referenceUtc = '2026-12-18T22:16:00Z';

  const store = new InMemoryDynamoDbResponseStore();
  await store.putTrustedPriceCatalog(PRICE_CATALOG_V1);
  await store.putTrustedWorkloadIntent(
    buildRehearsalWorkloadIntent({
      referenceUtc,
      protectionStatus: 'opted-in',
      resourceId: REHEARSAL_LAMBDA_ID,
    }),
  );
  const controlState: ResponseControlState = {
    schemaVersion: SCHEMA_VERSION_V1,
    accountAlias: WINTER_FEST_ACCOUNT,
    expectedAwsAccountId,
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
    updatedAtUtc: referenceUtc,
  };
  await store.putTrustedControlState(controlState);
  await store.putTrustedActorIdentity({
    actorId: 'operator-winter-fest',
    actorType: 'human-operator',
    accountAlias: WINTER_FEST_ACCOUNT,
    expectedAwsAccountId,
    roles: ['credit-guard:approver', 'credit-guard:undo-operator'],
    authenticatedAtUtc: '2026-12-18T22:00:00Z',
    sessionExpiresAtUtc: '2026-12-19T06:00:00Z',
    mfaVerified: true,
  });

  const authConfig = {
    expectedIssuer: issuer,
    expectedAudience: audience,
    hmacSha256Secret,
    trustApiGatewayAuthorizer: false,
  };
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
    authConfig,
    serviceClock: () => '2026-12-18T22:25:00Z',
    accountAlias: WINTER_FEST_ACCOUNT,
    expectedAwsAccountId,
    region: WINTER_FEST_REGION,
    mutationsEnabled: false,
  });

  if (replay.proposal) {
    await workers.initCallbackHandler({
      executionId,
      phase: 'execute',
      taskToken: 'local-demo-private-callback-token',
      proposal: replay.proposal,
    });
  }

  const initialState = {
    ...createInitialDashboardState({
      accountAlias: WINTER_FEST_ACCOUNT,
      region: WINTER_FEST_REGION,
      issuer,
      audience,
      provenance: 'synthetic-fixture',
    }),
    incident: replay.incident,
    evidence: replay.evidence,
    proposal: replay.proposal,
    forecast: fullReplay.freeRunwayDepletionEarlier,
    notifications: [
      {
        id: 'notif-demo-1',
        severity: 'warning' as const,
        message: 'Winter rehearsal spike detected; Ask dry-run preview ready (mutations disabled).',
        recordedAtUtc: referenceUtc,
      },
    ],
  };

  const { server, getState } = createDashboardHttpServer({
    initialState,
    authConfig,
    expectedAccountAlias: WINTER_FEST_ACCOUNT,
    expectedAwsAccountId,
    approvalHandler: (ev) => workers.approvalEndpointHandler(ev),
  });

  return {
    server,
    getState,
    executionId,
    store,
    issuer,
    audience,
    hmacSha256Secret,
  };
}

const entryArg = process.argv[1]?.replace(/\\/g, '/') ?? '';
if (entryArg.endsWith('/cli.js') || entryArg.endsWith('/cli.ts')) {
  const port = Number(process.env['PORT'] ?? 4173);
  const ctx = await buildDemoDashboardServer();
  ctx.server.listen(port, '127.0.0.1', () => {
    const addr = ctx.server.address() as AddressInfo;
    console.log(
      `Credit Guard Dashboard listening on http://127.0.0.1:${addr.port} (executionId=${ctx.executionId}, mutations=false)`,
    );
  });
}
