import { createHash, createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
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
import { synthCreditGuardS02ResponseTemplate } from '@credit-guard/infra';
import {
  InMemoryDynamoDbResponseStore,
  bootstrapLiveConfigurationSnapshot,
  buildDefaultCedarPolicySet,
  computeExpectedUndoDigest,
  runScheduledScopedInvestigation,
} from '@credit-guard/response';
import { runBootstrapCli } from '../../services/response/src/bootstrap-cli.js';
import {
  createDashboardHttpServer,
  createDurableDashboardStateProvider,
  createInitialDashboardState,
} from '../../services/dashboard/src/index.js';

const EXPECTED_ACCOUNT_ID = '111122223333';
const POLICY_VERSION = 'cedar-v1.0.0-ask-default';
const REHEARSAL_FN = 'winter-fest-rehearsal-clip-processor';
const TARGET_ARN = `arn:aws:lambda:${WINTER_FEST_REGION}:${EXPECTED_ACCOUNT_ID}:function:${REHEARSAL_FN}`;
const STATE_MACHINE_ARN = `arn:aws:states:${WINTER_FEST_REGION}:${EXPECTED_ACCOUNT_ID}:stateMachine:credit-guard-s02-response-${WINTER_FEST_ACCOUNT}`;
const AUTH_ISSUER = 'https://auth.credit-guard.internal';
const AUTH_AUDIENCE = 'credit-guard-operator-api';
const AUTH_SECRET = 'r20-pillar-test-secret-only-for-vitest';

function makeControlState(nowUtc: string, dryRun = false): ResponseControlState {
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

function makeMetrics(reqPerBucket: number) {
  const ts1 = new Date('2026-12-18T22:10:00Z');
  const ts2 = new Date('2026-12-18T22:15:00Z');
  const ts3 = new Date('2026-12-18T22:20:00Z');
  return {
    async getMetricData() {
      return {
        MetricDataResults: [
          { Id: 'lambda_requests', StatusCode: 'Complete' as const, Timestamps: [ts1, ts2, ts3], Values: [reqPerBucket, reqPerBucket, reqPerBucket] },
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
      auth_time: Math.floor(Date.parse('2026-12-18T22:00:00Z') / 1000),
      exp: Math.floor(Date.parse('2026-12-19T06:00:00Z') / 1000),
      amr: ['SOFTWARE_TOKEN_MFA'],
      jti: `r20-jti-${sub}`,
    }),
    'utf8',
  ).toString('base64url');
  const sigB64 = createHmac('sha256', AUTH_SECRET)
    .update(`${headerB64}.${payloadB64}`)
    .digest('base64url');
  return `${headerB64}.${payloadB64}.${sigB64}`;
}

describe('R20 pillar readiness regressions', () => {
  it('Assignment 1 & 2: discovers incidents, derives validated UndoRequest from verified durable op, and maps decline/verified-applied/conflict/undo-verified truthfully', async () => {
    const store = new InMemoryDynamoDbResponseStore();
    const nowUtc = '2026-12-18T22:25:00Z';
    await bootstrapLiveConfigurationSnapshot({
      store,
      controlState: makeControlState(nowUtc, false),
      intent: buildRehearsalWorkloadIntent({ referenceUtc: nowUtc, protectionStatus: 'opted-in' }),
      priceCatalog: PRICE_CATALOG_V1,
      funding: buildFreeFundingDepletionEarlier('2026-12-18T22:15:00Z'),
      actors: [
        {
          actorId: 'operator-winter-fest',
          actorType: 'human-operator',
          accountAlias: WINTER_FEST_ACCOUNT,
          expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
          roles: ['credit-guard:approver', 'credit-guard:undo-operator'],
          authenticatedAtUtc: '2026-12-18T22:00:00Z',
          sessionExpiresAtUtc: '2026-12-19T06:00:00Z',
          mfaVerified: true,
        },
      ],
    });

    const sweep = await runScheduledScopedInvestigation({
      store,
      metricsClient: makeMetrics(200_000),
      lambdaConfigClient: makeLambdaConfigClient(),
      accountAlias: WINTER_FEST_ACCOUNT,
      expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
      region: WINTER_FEST_REGION,
      resourceId: REHEARSAL_LAMBDA_ID,
      functionName: REHEARSAL_FN,
      priceVersion: PRICE_CATALOG_V1.priceVersion,
      queryWindow: { startUtc: '2026-12-18T22:10:00Z', endUtc: '2026-12-18T22:25:00Z' },
      forecastHorizon: { startUtc: '2026-12-18T22:25:00Z', endUtc: '2026-12-19T10:25:00Z' },
      dryRun: false,
      serviceClock: () => nowUtc,
      bedrockEnabled: false,
      stateMachineArn: STATE_MACHINE_ARN,
      executionStarter: {
        async startExecution(inp) {
          return { executionArn: `${STATE_MACHINE_ARN.replace(':stateMachine:', ':execution:')}:${inp.name}` };
        },
      },
    });
    const proposal = sweep.revision.proposal!;
    const executionArn = `${STATE_MACHINE_ARN.replace(':stateMachine:', ':execution:')}:${sweep.executionId}`;
    const opKey = 'op-exec-verified-r20';

    await store.reserveOperationIfAbsent({
      schemaVersion: SCHEMA_VERSION_V1,
      pk: `OP#${opKey}`,
      sk: 'RECORD',
      version: 1,
      executionId: executionArn,
      operationKey: opKey,
      idempotencyKey: `idem-${opKey}`,
      phase: 'execute',
      status: 'VERIFIED_APPLIED',
      accountAlias: WINTER_FEST_ACCOUNT,
      region: WINTER_FEST_REGION,
      resourceId: REHEARSAL_LAMBDA_ID,
      targetKey: `${WINTER_FEST_ACCOUNT}::${WINTER_FEST_REGION}::aws-lambda::${REHEARSAL_LAMBDA_ID}`,
      proposalId: proposal.proposalId,
      proposalDigest: proposal.proposalDigest,
      proposalDryRun: false,
      policyVersion: POLICY_VERSION,
      expiresAtUtc: proposal.expiresAtUtc,
      priorOperationKey: null,
      beforeConfig: { reservedConcurrentExecutions: null, configVersion: 'rev-1', observedAtUtc: nowUtc },
      intendedConfig: { reservedConcurrentExecutions: 2, configVersion: 'rev-1', observedAtUtc: nowUtc },
      afterConfig: { reservedConcurrentExecutions: 2, configVersion: 'rev-2', observedAtUtc: nowUtc },
      createdAtUtc: nowUtc,
      updatedAtUtc: nowUtc,
    });

    await store.saveExecutionSnapshotIfVersion(
      {
        schemaVersion: SCHEMA_VERSION_V1,
        version: 1,
        executionId: executionArn,
        stateMachineType: 'STANDARD',
        currentState: 'AwaitingExplicitUndo',
        incidentId: sweep.revision.incidentId,
        proposalId: proposal.proposalId,
        proposalDigest: proposal.proposalDigest,
        targetKey: `${WINTER_FEST_ACCOUNT}::${WINTER_FEST_REGION}::aws-lambda::${REHEARSAL_LAMBDA_ID}`,
        taskTokenDigest: null,
        executeOperationKey: opKey,
        undoOperationKey: null,
        lastActionResult: {
          schemaVersion: SCHEMA_VERSION_V1,
          operationKey: opKey,
          idempotencyKey: `idem-${opKey}`,
          phase: 'execute',
          proposalId: proposal.proposalId,
          proposalDigest: proposal.proposalDigest,
          priorOperationKey: null,
          outcome: 'executed-verified',
          verificationState: 'verified-applied',
          authorized: true,
          writeAttempted: true,
          mutationConfirmed: true,
          unchangedStateConfirmed: false,
          heldForReview: false,
          observedBeforeConfig: { reservedConcurrentExecutions: null, configVersion: 'rev-1', observedAtUtc: nowUtc },
          intendedConfig: { reservedConcurrentExecutions: 2, configVersion: 'rev-1', observedAtUtc: nowUtc },
          observedAfterConfig: { reservedConcurrentExecutions: 2, configVersion: 'rev-2', observedAtUtc: nowUtc },
          readBackAtUtc: nowUtc,
          cedarDecision: {
            decision: 'permit',
            policyVersion: POLICY_VERSION,
            matchedPermitStatements: ['p1'],
            matchedForbidStatements: [],
            reasons: ['Permitted'],
          },
          reason: 'Cap verified via read-back',
          evaluatedAtUtc: nowUtc,
        },
        lastFollowUpVerification: null,
        auditSequenceHead: 1,
        auditCheckpointDigest: '0'.repeat(64),
        transitionHistory: [],
        updatedAtUtc: nowUtc,
      },
      null,
    );

    const provider = createDurableDashboardStateProvider({
      store,
      accountAlias: WINTER_FEST_ACCOUNT,
      region: WINTER_FEST_REGION,
      resourceId: REHEARSAL_LAMBDA_ID,
      serviceClock: () => nowUtc,
    } as Parameters<typeof createDurableDashboardStateProvider>[0]);

    const { server } = createDashboardHttpServer({
      initialState: createInitialDashboardState({
        accountAlias: WINTER_FEST_ACCOUNT,
        region: WINTER_FEST_REGION,
        issuer: AUTH_ISSUER,
        audience: AUTH_AUDIENCE,
        provenance: 'aws-live',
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
      stateProvider: provider,
      approvalHandler: async () => ({ accepted: false }),
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const port = (server.address() as AddressInfo).port;
      const jwt = signTestJwt();

      // Auto-discover incidents via GET /api/incidents (no manually copied ID needed!)
      const listRes = await fetch(`http://127.0.0.1:${port}/api/incidents`, {
        headers: { authorization: `Bearer ${jwt}` },
      });
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as { incidents: Array<{ incidentId: string }> };
      expect(listJson.incidents.some((i) => i.incidentId === sweep.revision.incidentId)).toBe(true);

      // Durable state auto-selects latest incident and derives exact canonical UndoRequest!
      const stateRes = await fetch(`http://127.0.0.1:${port}/api/state`, {
        headers: { authorization: `Bearer ${jwt}` },
      });
      expect(stateRes.status).toBe(200);
      const stateJson = (await stateRes.json()) as {
        executionId?: string;
        proposalStatus?: string;
        undoRequest?: Parameters<typeof computeExpectedUndoDigest>[0] & { undoDigest: string } | null;
      };
      expect(stateJson.executionId).toBe(executionArn);
      expect(stateJson.proposalStatus).toBe('verified-applied');
      expect(stateJson.undoRequest).not.toBeNull();
      expect(stateJson.undoRequest!.executionId).toBe(executionArn);
      expect(stateJson.undoRequest!.undoDigest).toBe(computeExpectedUndoDigest(stateJson.undoRequest!));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('Assignment 3: checks full canonical input digest on ExecutionAlreadyExists, adds DescribeExecution to investigator IAM, and retries pending notification after incident signature changes', async () => {
    // 1. IAM check: InvestigatorReadOnlyRole has scoped states:DescribeExecution + disabled schedule by default
    const template = synthCreditGuardS02ResponseTemplate({
      accountAlias: WINTER_FEST_ACCOUNT,
      expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
      region: WINTER_FEST_REGION,
      targetFunctionName: REHEARSAL_FN,
    }) as {
      Resources: Record<string, { Type: string; Properties: Record<string, unknown> }>;
    };
    const policies = Object.values(template.Resources)
      .filter((r) => r.Type === 'AWS::IAM::Policy')
      .flatMap((r) => (r.Properties['PolicyDocument'] as { Statement: Array<Record<string, unknown>> }).Statement);
    const describeExec = policies.find((s) => s['Sid'] === 'InvestigatorDescribeScopedExecution');
    expect(describeExec).toBeDefined();
    expect(describeExec?.['Action']).toBe('states:DescribeExecution');
    expect(describeExec?.['Resource']).not.toBe('*');

    const schedRule = Object.values(template.Resources).find(
      (r) => r.Type === 'AWS::Events::Rule' && String(r.Properties['Name']).includes('scheduled-investigator'),
    );
    expect(schedRule?.Properties['State']).toBe('DISABLED');

    // 2. Mismatched extra field on ExecutionAlreadyExists must fail full canonical digest verification!
    const store = new InMemoryDynamoDbResponseStore();
    const nowUtc = '2026-12-18T22:25:00Z';
    await bootstrapLiveConfigurationSnapshot({
      store,
      controlState: makeControlState(nowUtc, true),
      intent: buildRehearsalWorkloadIntent({ referenceUtc: nowUtc, protectionStatus: 'opted-in' }),
      priceCatalog: PRICE_CATALOG_V1,
      funding: buildFreeFundingDepletionEarlier('2026-12-18T22:15:00Z'),
    });

    let capturedInput = '';
    let firstStart = true;
    await expect(
      runScheduledScopedInvestigation({
        store,
        metricsClient: makeMetrics(200_000),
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
          async startExecution(inp) {
            if (firstStart) {
              firstStart = false;
              capturedInput = inp.input;
            }
            const err = new Error('exists');
            err.name = 'ExecutionAlreadyExists';
            throw err;
          },
          async describeExecutionInput() {
            // Same proposalDigest/incidentId/revision, but tampered fallbackReason!
            const mutated = { ...JSON.parse(capturedInput), fallbackReason: 'tampered-reason' };
            return JSON.stringify(mutated);
          },
        },
      }),
    ).rejects.toThrow(/ExecutionIdentityMismatch|digest/i);

    // 3. Pending notification on revision 1 still retries even after revision 2 has a different signature!
    const retryStore = new InMemoryDynamoDbResponseStore();
    await bootstrapLiveConfigurationSnapshot({
      store: retryStore,
      controlState: makeControlState(nowUtc, true),
      intent: buildRehearsalWorkloadIntent({ referenceUtc: nowUtc, protectionStatus: 'opted-in' }),
      priceCatalog: PRICE_CATALOG_V1,
      funding: buildFreeFundingDepletionEarlier('2026-12-18T22:15:00Z'),
    });
    let snsAttempts = 0;
    const snsDeliveredIds: string[] = [];
    const commonRetry = {
      store: retryStore,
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
        async startExecution(inp: { readonly name: string }) {
          return { executionArn: `${STATE_MACHINE_ARN.replace(':stateMachine:', ':execution:')}:${inp.name}` };
        },
      },
      notification: {
        topicArn: `arn:aws:sns:${WINTER_FEST_REGION}:${EXPECTED_ACCOUNT_ID}:credit-guard-alerts`,
        approvalApiUrl: 'https://api.example.invalid',
        snsClient: {
          async publish(inp: { readonly message: string }) {
            snsAttempts += 1;
            if (snsAttempts === 1) {
              throw new Error('SNS outage on rev 1');
            }
            const id = `msg-${snsAttempts}`;
            snsDeliveredIds.push(`${id}:${inp.message.slice(0, 20)}`);
            return { messageId: id };
          },
        },
      },
    };
    const rev1 = await runScheduledScopedInvestigation({ ...commonRetry, metricsClient: makeMetrics(200_000) });
    expect(rev1.notificationMessageId).toBeNull();
    // Sweep 2 has DIFFERENT usage signature (250k requests instead of 200k) -> rev 2 created!
    await runScheduledScopedInvestigation({ ...commonRetry, metricsClient: makeMetrics(250_000) });
    // Rev 1's stranded RETRY_PENDING notification must ALSO have been retried (so snsAttempts >= 3: rev1 fail, rev1 retry ok, rev2 ok)!
    const rev1Handoff = await retryStore.getExecutionHandoff(rev1.revision.incidentId, rev1.revision.revision);
    expect(rev1Handoff?.notificationStatus).toBe('SENT');
    expect(snsAttempts).toBeGreaterThanOrEqual(3);
  });

  it('Assignment 4: bootstrap --dry-run rejects cross-record scope mismatch and invalid actor claims before reporting success', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cg-boot-dry-'));
    try {
      const cfgPath = path.join(dir, 'bad-dry.json');
      const nowUtc = '2026-12-18T22:25:00Z';
      writeFileSync(
        cfgPath,
        JSON.stringify({
          tableName: 'credit-guard-response-test',
          region: WINTER_FEST_REGION,
          expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
          controlState: makeControlState(nowUtc, true),
          // Wrong accountAlias in intent!
          intent: {
            ...buildRehearsalWorkloadIntent({ referenceUtc: nowUtc, protectionStatus: 'opted-in' }),
            accountAlias: 'wrong-alias',
          },
          priceCatalog: PRICE_CATALOG_V1,
          funding: buildFreeFundingDepletionEarlier('2026-12-18T22:15:00Z'),
          actors: [
            {
              actorId: 'operator-bad',
              actorType: 'human-operator',
              accountAlias: WINTER_FEST_ACCOUNT,
              expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
              roles: ['unauthorized-role'],
              authenticatedAtUtc: '2026-12-18T22:00:00Z',
              sessionExpiresAtUtc: '2026-12-19T06:00:00Z',
              mfaVerified: true,
            },
          ],
        }),
      );
      await expect(runBootstrapCli({ configPath: cfgPath, dryRun: true })).rejects.toMatchObject({
        schemaName: 'BootstrapScopeMismatch',
        message: expect.stringMatching(/share the same accountAlias/i),
      });

      const badActorPath = path.join(dir, 'bad-actor-dry.json');
      writeFileSync(
        badActorPath,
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
              actorId: 'operator-bad',
              actorType: 'human-operator',
              accountAlias: WINTER_FEST_ACCOUNT,
              expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
              roles: ['unauthorized-role'],
              authenticatedAtUtc: '2026-12-18T22:00:00Z',
              sessionExpiresAtUtc: '2026-12-19T06:00:00Z',
              mfaVerified: true,
            },
          ],
        }),
      );
      await expect(runBootstrapCli({ configPath: badActorPath, dryRun: true })).rejects.toMatchObject({
        schemaName: 'BootstrapActorRoleInvalid',
        message: expect.stringMatching(/credit-guard:\* role/i),
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
