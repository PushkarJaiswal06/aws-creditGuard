import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  SCHEMA_VERSION_V1,
  type ResponseControlState,
} from '@credit-guard/contracts';
import {
  PRICE_CATALOG_V1,
  REHEARSAL_LAMBDA_ID,
  WINTER_FEST_ACCOUNT,
  WINTER_FEST_REGION,
  buildFreeFundingDepletionEarlier,
  buildRehearsalWorkloadIntent,
} from '@credit-guard/estimator';
import {
  InMemoryDynamoDbResponseStore,
  SimulatedAwsLambdaTarget,
  bootstrapLiveConfigurationSnapshot,
  buildAuthenticatedIncidentNotification,
  buildDefaultCedarPolicySet,
  collectLiveFollowUpTelemetry,
  createS02WorkerHandlers,
  runScheduledScopedInvestigation,
} from '@credit-guard/response';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createDashboardHttpServer,
  createDurableDashboardStateProvider,
  createInitialDashboardState,
} from '../../services/dashboard/src/index.js';
import { runBootstrapCli } from '../../services/response/src/bootstrap-cli.js';

const EXPECTED_ACCOUNT_ID = '111122223333';
const POLICY_VERSION = 'cedar-v1.0.0-ask-default';
const REHEARSAL_FN = 'winter-fest-rehearsal-clip-processor';
const TARGET_ARN = `arn:aws:lambda:${WINTER_FEST_REGION}:${EXPECTED_ACCOUNT_ID}:function:${REHEARSAL_FN}`;
const STATE_MACHINE_ARN = `arn:aws:states:${WINTER_FEST_REGION}:${EXPECTED_ACCOUNT_ID}:stateMachine:credit-guard-s02-response-${WINTER_FEST_ACCOUNT}`;
const AUTH_ISSUER = 'https://auth.credit-guard.internal';
const AUTH_AUDIENCE = 'credit-guard-operator-api';
const AUTH_SECRET = 'r19-gates-test-secret-only-for-vitest';

function makeControlState(nowUtc: string, dryRun = true): ResponseControlState {
  return {
    schemaVersion: SCHEMA_VERSION_V1,
    accountAlias: WINTER_FEST_ACCOUNT,
    expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
    region: WINTER_FEST_REGION,
    resourceId: REHEARSAL_LAMBDA_ID,
    protectionStatus: 'opted-in',
    globalPause: false,
    dryRun,
    emergencyBrakeEnabled: true,
    policyVersion: POLICY_VERSION,
    standingPolicies: [],
    cedarPolicySet: buildDefaultCedarPolicySet({
      policyVersion: POLICY_VERSION,
      accountAlias: WINTER_FEST_ACCOUNT,
      region: WINTER_FEST_REGION,
      resourceId: REHEARSAL_LAMBDA_ID,
    }),
    updatedAtUtc: nowUtc,
  };
}

function makeCompleteMetricsClient() {
  const ts1 = new Date('2026-12-18T22:10:00Z');
  const ts2 = new Date('2026-12-18T22:15:00Z');
  const ts3 = new Date('2026-12-18T22:20:00Z');
  return {
    async getMetricData() {
      return {
        MetricDataResults: [
          { Id: 'lambda_requests', StatusCode: 'Complete' as const, Timestamps: [ts1, ts2, ts3], Values: [200_000, 200_000, 200_000] },
          { Id: 'lambda_duration', StatusCode: 'Complete' as const, Timestamps: [ts1, ts2, ts3], Values: [1_200_000_000, 1_200_000_000, 1_200_000_000] },
        ],
      };
    },
  };
}

function makeLambdaConfigClient() {
  return {
    async getFunctionConfiguration() {
      return {
        FunctionName: REHEARSAL_FN,
        FunctionArn: TARGET_ARN,
        MemorySize: 512,
        Architectures: ['x86_64'],
        RevisionId: 'rev-1',
        LastModified: '2026-12-18T21:00:00.000+0000',
      };
    },
    async getFunctionConcurrency() {
      return {};
    },
  };
}

function signTestJwt(sub = 'operator-winter-fest'): string {
  const headerB64 = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' }), 'utf8').toString('base64url');
  const payloadB64 = Buffer.from(
    JSON.stringify({
      iss: AUTH_ISSUER,
      aud: AUTH_AUDIENCE,
      sub,
      account_alias: WINTER_FEST_ACCOUNT,
      aws_account_id: EXPECTED_ACCOUNT_ID,
      roles: ['credit-guard:approver', 'credit-guard:undo-operator'],
      auth_time: Math.floor(Date.parse('2026-12-18T22:24:00Z') / 1000),
      exp: Math.floor(Date.parse('2026-12-19T06:00:00Z') / 1000),
      amr: ['SOFTWARE_TOKEN_MFA'],
      jti: `r19-jti-${sub}`,
    }),
    'utf8',
  ).toString('base64url');
  const sigB64 = createHmac('sha256', AUTH_SECRET)
    .update(`${headerB64}.${payloadB64}`)
    .digest('base64url');
  return `${headerB64}.${payloadB64}.${sigB64}`;
}

describe('R19 integration review gates', () => {
  it('Gate 1: verifies bootstrap read-back and derives scheduledInvestigatorHandler dryRun from trusted controls', async () => {
    const store = new InMemoryDynamoDbResponseStore();
    const nowUtc = '2026-12-18T22:25:00Z';

    // Simulate a dropped write on read-back -> bootstrap MUST fail closed
    const originalGetFunding = store.getTrustedFundingSnapshot.bind(store);
    store.getTrustedFundingSnapshot = async () => null;
    await expect(
      bootstrapLiveConfigurationSnapshot({
        store,
        controlState: makeControlState(nowUtc, true),
        intent: buildRehearsalWorkloadIntent({ referenceUtc: nowUtc, protectionStatus: 'opted-in' }),
        priceCatalog: PRICE_CATALOG_V1,
        funding: buildFreeFundingDepletionEarlier('2026-12-18T22:15:00Z'),
      }),
    ).rejects.toThrow(/read-back|BootstrapReadBack/i);
    store.getTrustedFundingSnapshot = originalGetFunding;

    // Valid bootstrap with dryRun: false in trusted controls
    const bootRes = (await bootstrapLiveConfigurationSnapshot({
      store,
      controlState: makeControlState(nowUtc, false),
      intent: buildRehearsalWorkloadIntent({ referenceUtc: nowUtc, protectionStatus: 'opted-in' }),
      priceCatalog: PRICE_CATALOG_V1,
      funding: buildFreeFundingDepletionEarlier('2026-12-18T22:15:00Z'),
    })) as { verifiedReadBack?: boolean };
    expect(bootRes.verifiedReadBack).toBe(true);

    // Event omitting dryRun derives false from trusted controls (while executor arming stays independent)
    const workers = createS02WorkerHandlers({
      store,
      lambdaClient: new SimulatedAwsLambdaTarget({
        functionName: REHEARSAL_LAMBDA_ID,
        initialReservedConcurrentExecutions: null,
      }),
      callbackClient: { sendTaskSuccess: async () => {}, sendTaskFailure: async () => {} },
      authConfig: {
        expectedIssuer: AUTH_ISSUER,
        expectedAudience: AUTH_AUDIENCE,
        hmacSha256Secret: AUTH_SECRET,
        trustApiGatewayAuthorizer: false,
      },
      serviceClock: () => nowUtc,
      accountAlias: WINTER_FEST_ACCOUNT,
      expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
      region: WINTER_FEST_REGION,
      mutationsEnabled: false,
      investigatorConfig: {
        bedrockEnabled: false,
        defaultResourceId: REHEARSAL_LAMBDA_ID,
        defaultFunctionName: REHEARSAL_FN,
        defaultPriceVersion: PRICE_CATALOG_V1.priceVersion,
      },
      telemetryClients: {
        metricsClient: makeCompleteMetricsClient(),
        lambdaConfigClient: makeLambdaConfigClient(),
      },
    });
    const sweep = await workers.scheduledInvestigatorHandler({
      queryWindow: { startUtc: '2026-12-18T22:10:00Z', endUtc: '2026-12-18T22:25:00Z' },
      forecastHorizon: { startUtc: '2026-12-18T22:25:00Z', endUtc: '2026-12-19T10:25:00Z' },
    });
    expect(sweep.revision.proposal?.dryRun).toBe(false);
    // Investigation without any resource action must NOT be audited as 'executed-verified'
    const audits = await store.listAuditEntries();
    const invAudit = audits.find((a) => a.operationKey.startsWith('investigate-'));
    expect(invAudit?.outcome).not.toBe('executed-verified');
  });

  it('Gate 2: persists handoff before SNS, fails closed on mismatched ExecutionAlreadyExists, and retries SNS without restarting SFN', async () => {
    const store = new InMemoryDynamoDbResponseStore();
    const nowUtc = '2026-12-18T22:25:00Z';
    await bootstrapLiveConfigurationSnapshot({
      store,
      controlState: makeControlState(nowUtc, true),
      intent: buildRehearsalWorkloadIntent({ referenceUtc: nowUtc, protectionStatus: 'opted-in' }),
      priceCatalog: PRICE_CATALOG_V1,
      funding: buildFreeFundingDepletionEarlier('2026-12-18T22:15:00Z'),
    });

    // 1. Fail handoff persistence once -> error MUST propagate (not swallowed!) and SNS must NOT fire yet
    const origPutHandoff = store.putExecutionHandoffIfAbsent!.bind(store);
    let failHandoffOnce = true;
    store.putExecutionHandoffIfAbsent = async (rec) => {
      if (failHandoffOnce) {
        failHandoffOnce = false;
        throw new Error('DynamoDB transient write failure');
      }
      return origPutHandoff(rec);
    };

    let startCalls = 0;
    let snsCalls = 0;
    let lastStartedInput = '';
    let failSnsOnce = true;
    const baseParams = {
      store,
      metricsClient: makeCompleteMetricsClient(),
      lambdaConfigClient: makeLambdaConfigClient(),
      accountAlias: WINTER_FEST_ACCOUNT,
      expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
      region: WINTER_FEST_REGION,
      resourceId: REHEARSAL_LAMBDA_ID,
      functionName: REHEARSAL_FN,
      priceVersion: PRICE_CATALOG_V1.priceVersion,
      queryWindow: { startUtc: '2026-12-18T22:10:00Z', endUtc: '2026-12-18T22:25:00Z' },
      forecastHorizon: { startUtc: '2026-12-18T22:25:00Z', endUtc: '2026-12-19T10:25:00Z' },
      serviceClock: () => nowUtc,
      bedrockEnabled: false,
      stateMachineArn: STATE_MACHINE_ARN,
      executionStarter: {
        async startExecution(inp: { readonly name: string; readonly input: string }) {
          startCalls += 1;
          if (startCalls === 1) {
            lastStartedInput = inp.input;
            return { executionArn: `${STATE_MACHINE_ARN.replace(':stateMachine:', ':execution:')}:${inp.name}` };
          }
          const err = new Error('Execution already exists');
          err.name = 'ExecutionAlreadyExists';
          throw err;
        },
        async describeExecutionInput() {
          return lastStartedInput;
        },
      },
      notification: {
        topicArn: `arn:aws:sns:${WINTER_FEST_REGION}:${EXPECTED_ACCOUNT_ID}:credit-guard-alerts`,
        approvalApiUrl: 'https://api.example.invalid',
        snsClient: {
          async publish() {
            snsCalls += 1;
            if (failSnsOnce) {
              failSnsOnce = false;
              throw new Error('SNS temporary outage');
            }
            return { messageId: `sns-ok-${snsCalls}` };
          },
        },
      },
    };

    await expect(runScheduledScopedInvestigation(baseParams)).rejects.toThrow(/DynamoDB transient/);
    expect(snsCalls).toBe(0);

    // 2. Recovery sweep verifies ExecutionAlreadyExists input, persists handoff, SNS fails -> still recorded
    const rec1 = await runScheduledScopedInvestigation(baseParams);
    expect(rec1.executionStarted).toBe(false);
    expect(rec1.notificationMessageId).toBeNull();
    expect(snsCalls).toBe(1);

    // 3. Next sweep retries ONLY SNS notification without calling StartExecution again!
    const startCallsBefore = startCalls;
    const rec2 = await runScheduledScopedInvestigation(baseParams);
    expect(startCalls).toBe(startCallsBefore);
    expect(rec2.notificationMessageId).toBe('sns-ok-2');
    expect(snsCalls).toBe(2);

    // 4. Mismatched ExecutionAlreadyExists input MUST fail closed!
    const badStore = new InMemoryDynamoDbResponseStore();
    await bootstrapLiveConfigurationSnapshot({
      store: badStore,
      controlState: makeControlState(nowUtc, true),
      intent: buildRehearsalWorkloadIntent({ referenceUtc: nowUtc, protectionStatus: 'opted-in' }),
      priceCatalog: PRICE_CATALOG_V1,
      funding: buildFreeFundingDepletionEarlier('2026-12-18T22:15:00Z'),
    });
    await expect(
      runScheduledScopedInvestigation({
        ...baseParams,
        store: badStore,
        executionStarter: {
          async startExecution() {
            const err = new Error('Execution already exists');
            err.name = 'ExecutionAlreadyExists';
            throw err;
          },
          async describeExecutionInput() {
            return JSON.stringify({ proposal: { proposalDigest: 'f'.repeat(64) }, incidentId: 'wrong', revision: 99 });
          },
        },
      }),
    ).rejects.toThrow(/mismatch|ExecutionIdentityMismatch/i);
  });

  it('Gate 3: collects ApproximateAgeOfOldestMessage from CloudWatch AWS/SQS metric rather than SQS GetQueueAttributes', async () => {
    const store = new InMemoryDynamoDbResponseStore();
    const nowUtc = '2026-12-18T22:30:00Z';
    await bootstrapLiveConfigurationSnapshot({
      store,
      controlState: makeControlState(nowUtc, true),
      intent: buildRehearsalWorkloadIntent({ referenceUtc: nowUtc, protectionStatus: 'opted-in' }),
      priceCatalog: PRICE_CATALOG_V1,
      funding: buildFreeFundingDepletionEarlier('2026-12-18T22:15:00Z'),
    });

    const cwQueries: string[] = [];
    const live = await collectLiveFollowUpTelemetry({
      config: {
        productionMode: true,
        accountAlias: WINTER_FEST_ACCOUNT,
        expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
        region: WINTER_FEST_REGION,
        resourceId: REHEARSAL_LAMBDA_ID,
        functionName: REHEARSAL_FN,
        maxMetricAgeSeconds: 900,
        maxQueueAgeSeconds: 900,
        queueUrl: `https://sqs.${WINTER_FEST_REGION}.amazonaws.com/${EXPECTED_ACCOUNT_ID}/winter-fest-clips`,
      },
      store,
      priceCatalog: PRICE_CATALOG_V1,
      metricsClient: {
        async getMetricData(input) {
          for (const q of input.MetricDataQueries ?? []) {
            if (q.MetricStat?.Metric?.Namespace && q.MetricStat?.Metric?.MetricName) {
              cwQueries.push(`${q.MetricStat.Metric.Namespace}:${q.MetricStat.Metric.MetricName}`);
            }
          }
          const ts = new Date('2026-12-18T22:26:00Z');
          const results = (input.MetricDataQueries ?? []).map((q) => ({
            Id: q.Id ?? 'm',
            StatusCode: 'Complete' as const,
            Timestamps: [ts],
            Values: [
              q.MetricStat?.Metric?.MetricName === 'ApproximateAgeOfOldestMessage' ? 42 : 10,
            ],
          }));
          return { MetricDataResults: results };
        },
      },
      lambdaConfigClient: makeLambdaConfigClient(),
      sqsClient: {
        async getQueueAttributes(inp) {
          return {
            approximateNumberOfMessages: 15,
            // Real SQS GetQueueAttributes never returns ApproximateAgeOfOldestMessage!
            approximateAgeOfOldestMessageSeconds: null,
            observedAtUtc: inp.observedAtUtc,
          };
        },
      },
      windowStartUtc: '2026-12-18T22:25:00Z',
      windowEndUtc: '2026-12-18T22:30:00Z',
      serviceClock: () => nowUtc,
      persistTelemetrySample: false,
    });

    expect(cwQueries).toContain('AWS/SQS:ApproximateAgeOfOldestMessage');
    expect(live.queueSample?.oldestItemAgeSeconds).toBe(42);
    expect(live.queueSample?.queuedItems).toBe(15);
  });

  it('Gate 4: notification link targets browser GET console URL when dashboardBaseUrl is set (not POST-only API)', async () => {
    const store = new InMemoryDynamoDbResponseStore();
    const nowUtc = '2026-12-18T22:25:00Z';
    await bootstrapLiveConfigurationSnapshot({
      store,
      controlState: makeControlState(nowUtc, true),
      intent: buildRehearsalWorkloadIntent({ referenceUtc: nowUtc, protectionStatus: 'opted-in' }),
      priceCatalog: PRICE_CATALOG_V1,
      funding: buildFreeFundingDepletionEarlier('2026-12-18T22:15:00Z'),
    });
    const sweep = await runScheduledScopedInvestigation({
      store,
      metricsClient: makeCompleteMetricsClient(),
      lambdaConfigClient: makeLambdaConfigClient(),
      accountAlias: WINTER_FEST_ACCOUNT,
      expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
      region: WINTER_FEST_REGION,
      resourceId: REHEARSAL_LAMBDA_ID,
      functionName: REHEARSAL_FN,
      priceVersion: PRICE_CATALOG_V1.priceVersion,
      queryWindow: { startUtc: '2026-12-18T22:10:00Z', endUtc: '2026-12-18T22:25:00Z' },
      forecastHorizon: { startUtc: '2026-12-18T22:25:00Z', endUtc: '2026-12-19T10:25:00Z' },
      serviceClock: () => nowUtc,
      bedrockEnabled: false,
    });

    const notif = buildAuthenticatedIncidentNotification({
      channel: 'email',
      incident: sweep.assessment.incident,
      proposal: sweep.revision.proposal,
      approvalApiUrl: 'https://api.example.invalid',
      dashboardBaseUrl: 'https://console.example.invalid',
    } as Parameters<typeof buildAuthenticatedIncidentNotification>[0]);
    expect(notif.authenticatedActionUrl).toContain('https://console.example.invalid/?incidentId=');
    expect(notif.authenticatedActionUrl).not.toContain('/v1/approvals?');

    // Sanity check authenticated dashboard server wired to durable DynamoDB records returns the scheduled incident!
    const stateProvider = createDurableDashboardStateProvider({
      store,
      accountAlias: WINTER_FEST_ACCOUNT,
      region: WINTER_FEST_REGION,
      resourceId: REHEARSAL_LAMBDA_ID,
      defaultIncidentId: sweep.revision.incidentId,
    });
    const { server } = createDashboardHttpServer({
      initialState: createInitialDashboardState({
        accountAlias: WINTER_FEST_ACCOUNT,
        region: WINTER_FEST_REGION,
        issuer: AUTH_ISSUER,
        audience: AUTH_AUDIENCE,
      }),
      authConfig: {
        expectedIssuer: AUTH_ISSUER,
        expectedAudience: AUTH_AUDIENCE,
        hmacSha256Secret: AUTH_SECRET,
        trustApiGatewayAuthorizer: false,
      },
      expectedAccountAlias: WINTER_FEST_ACCOUNT,
      expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
      serviceClock: () => nowUtc,
      stateProvider,
      approvalHandler: async () => ({ accepted: false }),
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const port = (server.address() as AddressInfo).port;
      const res = await fetch(
        `http://127.0.0.1:${port}/api/state?incidentId=${encodeURIComponent(sweep.revision.incidentId)}`,
        { headers: { authorization: `Bearer ${signTestJwt()}` } },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        provenance: string;
        incident: typeof sweep.assessment.incident | null;
        forecast: typeof sweep.assessment.forecast | null;
        investigation: { source: string } | null;
        earnedAutonomy: { cleanApprovals: number };
      };
      expect(body.provenance).toBe('aws-live');
      expect(body.incident?.incidentId).toBe(sweep.revision.incidentId);
      expect(body.incident?.baselineComparison).toEqual(sweep.assessment.incident.baselineComparison);
      expect(body.forecast).toEqual(sweep.assessment.forecast);
      expect(body.investigation?.source).toBe('deterministic');
      expect(body.earnedAutonomy.cleanApprovals).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('Gate 1b: executable bootstrap CLI supports dry-run, verify-only, and applied-verified read-back', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cg-boot-'));
    try {
      const cfgPath = path.join(dir, 'bootstrap.json');
      const nowUtc = '2026-12-18T22:25:00Z';
      writeFileSync(
        cfgPath,
        JSON.stringify({
          tableName: 'credit-guard-response-test',
          region: WINTER_FEST_REGION,
          expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
          controlState: makeControlState(nowUtc, true),
          intent: buildRehearsalWorkloadIntent({ referenceUtc: nowUtc, protectionStatus: 'opted-in' }),
          priceCatalog: PRICE_CATALOG_V1,
          funding: buildFreeFundingDepletionEarlier('2026-12-18T22:15:00Z'),
          actors: [
            {
              actorId: 'operator-winter-fest',
              actorType: 'human-operator',
              accountAlias: WINTER_FEST_ACCOUNT,
              expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
              roles: ['credit-guard:approver'],
              authenticatedAtUtc: '2026-12-18T22:00:00Z',
              sessionExpiresAtUtc: '2026-12-19T06:00:00Z',
              mfaVerified: true,
            },
          ],
        }),
      );
      const store = new InMemoryDynamoDbResponseStore();

      const dry = await runBootstrapCli({ configPath: cfgPath, dryRun: true, storeFactory: () => store });
      expect(dry.mode).toBe('dry-run');
      expect(dry.ready).toBe(false);

      const before = await runBootstrapCli({ configPath: cfgPath, verifyOnly: true, storeFactory: () => store });
      expect(before.mode).toBe('verify-only');
      expect(before.ready).toBe(false);
      expect(before.missing.length).toBe(4);

      const applied = await runBootstrapCli({ configPath: cfgPath, storeFactory: () => store });
      expect(applied.mode).toBe('applied-verified');
      expect(applied.ready).toBe(true);
      expect(applied.actorCount).toBe(1);

      const after = await runBootstrapCli({ configPath: cfgPath, verifyOnly: true, storeFactory: () => store });
      expect(after.ready).toBe(true);
      expect(after.missing).toEqual([]);

      // R30 demo commands: --set-dry-run flips only the control flag and keeps console guardrails.
      const scope = [WINTER_FEST_ACCOUNT, WINTER_FEST_REGION, 'lambda:winter-fest-rehearsal-clip-processor'] as const;
      const intent = await store.getTrustedWorkloadIntent(...scope);
      const guarded = { ...intent!, protectedWindows: [{ startUtc: '2026-12-18T23:00:00.000Z', endUtc: '2026-12-19T01:00:00.000Z' }] };
      await store.putTrustedWorkloadIntent(guarded);
      const off = await runBootstrapCli({ configPath: cfgPath, setDryRun: false, storeFactory: () => store });
      expect(off).toMatchObject({ mode: 'control-updated', dryRunEnforced: false, ready: true });
      expect((await store.getTrustedControlState(...scope))?.dryRun).toBe(false);
      expect((await store.getTrustedWorkloadIntent(...scope))?.protectedWindows).toEqual(guarded.protectedWindows);
      const on = await runBootstrapCli({ configPath: cfgPath, setDryRun: true, storeFactory: () => store });
      expect(on.dryRunEnforced).toBe(true);
      expect((await store.getTrustedControlState(...scope))?.dryRun).toBe(true);
      await expect(runBootstrapCli({ configPath: cfgPath, setDryRun: true, storeFactory: () => new InMemoryDynamoDbResponseStore() }))
        .rejects.toThrow(/No trusted control state/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
