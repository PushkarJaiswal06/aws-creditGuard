import { createHash, createHmac } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  SCHEMA_VERSION_V1,
  canonicalizeUndoForDigest,
  type Proposal,
  type ResponseControlState,
  type UndoRequest,
} from '@credit-guard/contracts';
import type { CloudWatchMetricsClient, LambdaConfigClient } from '@credit-guard/collectors';
import {
  PRICE_CATALOG_V1,
  REHEARSAL_LAMBDA_ID,
  WINTER_FEST_ACCOUNT,
  WINTER_FEST_REGION,
  buildFreeFundingDepletionEarlier,
  buildRehearsalWorkloadIntent,
  buildSpikeObservations,
  evaluateLambdaSpikeScenario,
  runLocalReplay,
} from '@credit-guard/estimator';
import { synthCreditGuardS02ResponseTemplate } from '@credit-guard/infra';
import {
  CREDIT_GUARD_CEDAR_SCHEMA_V1,
  InMemoryDynamoDbResponseStore,
  SimulatedAwsLambdaTarget,
  assertProductionModeConfiguration,
  buildDefaultCedarPoliciesText,
  buildDefaultCedarPolicySet,
  buildS02ApprovalStateMachineDefinition,
  collectLiveFollowUpTelemetry,
  compileCedarPolicyText,
  createAwsSdkStepFunctionsCallbackClient,
  createS02WorkerHandlers,
  evaluateCedarTextPolicies,
  publishIncidentNotificationViaSns,
  verifyInboundIdentityClaims,
  type SqsQueueHealthClient,
  type StepFunctionsCallbackClient,
} from '@credit-guard/response';

const EXPECTED_ACCOUNT_ID = '111122223333';
const WRONG_ACCOUNT_ID = '999988887777';
const POLICY_VERSION = 'cedar-v1.0.0-ask-default';
const AUTH_ISSUER = 'https://auth.credit-guard.internal';
const AUTH_AUDIENCE = 'credit-guard-operator-api';
const AUTH_SECRET = 'test-hs256-signing-secret-do-not-use-in-prod';

function encodeBase64Url(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

function signHs256Jwt(
  payload: Record<string, unknown>,
  secret = AUTH_SECRET,
): string {
  const headerB64 = encodeBase64Url({ alg: 'HS256', typ: 'JWT' });
  const payloadB64 = encodeBase64Url(payload);
  const sigB64 = createHmac('sha256', secret)
    .update(`${headerB64}.${payloadB64}`)
    .digest('base64url');
  return `${headerB64}.${payloadB64}.${sigB64}`;
}

function buildJwtPayload(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    iss: AUTH_ISSUER,
    aud: AUTH_AUDIENCE,
    sub: 'operator-winter-fest',
    account_alias: WINTER_FEST_ACCOUNT,
    aws_account_id: EXPECTED_ACCOUNT_ID,
    roles: ['credit-guard:approver', 'credit-guard:undo-operator'],
    auth_time: Math.floor(Date.parse('2026-12-18T22:25:00Z') / 1000),
    exp: Math.floor(Date.parse('2026-12-19T02:00:00Z') / 1000),
    amr: ['pwd', 'mfa'],
    jti: 'jti-session-123',
    ...overrides,
  };
}

function buildExecProposal(): Proposal {
  const referenceUtc = '2026-12-18T22:16:00Z';
  const intent = buildRehearsalWorkloadIntent({
    referenceUtc,
    protectionStatus: 'opted-in',
    resourceId: REHEARSAL_LAMBDA_ID,
  });
  return evaluateLambdaSpikeScenario({
    observations: buildSpikeObservations({
      prefix: 's02-workers',
      resourceId: REHEARSAL_LAMBDA_ID,
      baseHourUtc: '2026-12-18T22:00:00Z',
    }),
    catalog: PRICE_CATALOG_V1,
    intent,
    referenceUtc,
    horizonHours: 12,
    dryRun: false,
  }).proposal!;
}

async function seedControlPlane(store: InMemoryDynamoDbResponseStore): Promise<void> {
  const intent = buildRehearsalWorkloadIntent({
    referenceUtc: '2026-12-18T22:25:00Z',
    protectionStatus: 'opted-in',
  });
  const controlState: ResponseControlState = {
    schemaVersion: SCHEMA_VERSION_V1,
    accountAlias: WINTER_FEST_ACCOUNT,
    expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
    region: WINTER_FEST_REGION,
    resourceId: REHEARSAL_LAMBDA_ID,
    protectionStatus: 'opted-in',
    globalPause: false,
    dryRun: false,
    emergencyBrakeEnabled: true,
    policyVersion: POLICY_VERSION,
    standingPolicies: [],
    cedarPolicySet: buildDefaultCedarPolicySet({
      policyVersion: POLICY_VERSION,
      accountAlias: WINTER_FEST_ACCOUNT,
      region: WINTER_FEST_REGION,
      resourceId: REHEARSAL_LAMBDA_ID,
    }),
    updatedAtUtc: '2026-12-18T22:20:00Z',
  };
  await store.putTrustedWorkloadIntent(intent);
  await store.putTrustedControlState(controlState);
  await store.putTrustedPriceCatalog(PRICE_CATALOG_V1);
  await store.putTrustedActorIdentity({
    actorId: 'operator-winter-fest',
    actorType: 'human-operator',
    accountAlias: WINTER_FEST_ACCOUNT,
    expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
    roles: ['credit-guard:approver', 'credit-guard:undo-operator'],
    authenticatedAtUtc: '2026-12-18T22:00:00Z',
    sessionExpiresAtUtc: '2026-12-19T02:00:00Z',
    mfaVerified: true,
  });
}

describe('S02 cloud workers, authenticated approval boundary, real Cedar WASM, live telemetry, and ASL data flow', () => {
  it('enforces signed JWT / API Gateway authorizer boundary, stores Step Functions tokens privately, and retries failed execute/undo callbacks', async () => {
    const store = new InMemoryDynamoDbResponseStore();
    await seedControlPlane(store);
    const proposal = buildExecProposal();
    const authConfig = {
      expectedIssuer: AUTH_ISSUER,
      expectedAudience: AUTH_AUDIENCE,
      hmacSha256Secret: AUTH_SECRET,
      trustApiGatewayAuthorizer: true,
    };

    // 1. Reject direct unauthenticated invocations and forged body claims
    expect(() =>
      verifyInboundIdentityClaims({
        event: {
          action: 'approve',
          executionId: 'exec-worker-1',
          proposal,
        },
        authConfig,
        expectedAccountAlias: WINTER_FEST_ACCOUNT,
        expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
      }),
    ).toThrow(/lacks verified JWT signature|direct unauthenticated invocations are denied/i);

    // 2. Reject invalid HMAC signature, wrong issuer, and wrong audience
    const badSigToken = signHs256Jwt(buildJwtPayload(), 'wrong-secret');
    expect(() =>
      verifyInboundIdentityClaims({
        event: {
          action: 'approve',
          executionId: 'exec-worker-1',
          authorizationHeader: `Bearer ${badSigToken}`,
        },
        authConfig,
        expectedAccountAlias: WINTER_FEST_ACCOUNT,
        expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
      }),
    ).toThrow(/InvalidJwtSignature|signature/i);

    const wrongIssToken = signHs256Jwt(buildJwtPayload({ iss: 'https://evil.example' }));
    expect(() =>
      verifyInboundIdentityClaims({
        event: {
          action: 'approve',
          executionId: 'exec-worker-1',
          authorizationHeader: `Bearer ${wrongIssToken}`,
        },
        authConfig,
        expectedAccountAlias: WINTER_FEST_ACCOUNT,
        expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
      }),
    ).toThrow(/JWT issuer .* does not match/i);

    const wrongAudToken = signHs256Jwt(buildJwtPayload({ aud: 'other-api' }));
    expect(() =>
      verifyInboundIdentityClaims({
        event: {
          action: 'approve',
          executionId: 'exec-worker-1',
          authorizationHeader: `Bearer ${wrongAudToken}`,
        },
        authConfig,
        expectedAccountAlias: WINTER_FEST_ACCOUNT,
        expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
      }),
    ).toThrow(/JWT audience|aud/i);

    // 3. Real Step Functions SDK callback client wired with STS scope verification
    const sentCommands: Array<{ readonly kind: string; readonly token: string; readonly payload: string }> = [];
    let failFirstSfnCall = true;
    const fakeSfnSdk = {
      config: {
        region: async () => WINTER_FEST_REGION,
        credentials: async () => ({ accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'secret' }),
      },
      async send(command: { constructor: { name: string }; input: Record<string, string> }) {
        if (command.constructor.name === 'DescribeExecutionCommand') {
          return { status: 'RUNNING' };
        }
        if (command.constructor.name === 'GetExecutionHistoryCommand') {
          return { events: [] };
        }
        if (failFirstSfnCall) {
          failFirstSfnCall = false;
          throw new Error('StepFunctions network timeout');
        }
        sentCommands.push({
          kind: command.constructor.name,
          token: command.input['taskToken']!,
          payload: command.input['output'] ?? command.input['cause'] ?? '',
        });
        return {};
      },
    };
    const callbackClient = createAwsSdkStepFunctionsCallbackClient({
      region: WINTER_FEST_REGION,
      expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
      stateMachineArn: `arn:aws:states:${WINTER_FEST_REGION}:${EXPECTED_ACCOUNT_ID}:stateMachine:credit-guard-s02-response-${WINTER_FEST_ACCOUNT}`,
      sdkClient: fakeSfnSdk as unknown as Parameters<typeof createAwsSdkStepFunctionsCallbackClient>[0]['sdkClient'],
      stsClientFactory: () => ({
        async getCallerIdentity() {
          return { Account: EXPECTED_ACCOUNT_ID };
        },
      }),
    });

    const lambdaTarget = new SimulatedAwsLambdaTarget({
      functionName: REHEARSAL_LAMBDA_ID,
      initialReservedConcurrentExecutions: null,
    });
    const workers = createS02WorkerHandlers({
      store,
      lambdaClient: lambdaTarget,
      callbackClient,
      authConfig,
      serviceClock: () => '2026-12-18T22:25:00Z',
      accountAlias: WINTER_FEST_ACCOUNT,
      expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
      region: WINTER_FEST_REGION,
      mutationsEnabled: true,
      allowedMutationArn: `arn:aws:lambda:${WINTER_FEST_REGION}:${EXPECTED_ACCOUNT_ID}:function:winter-fest-rehearsal-clip-processor`,
      mutationsArmedAtUtc: '2026-12-18T22:00:00Z',
      mutationsArmedUntilUtc: '2026-12-18T22:55:00Z',
    });

    const initOut = await workers.initCallbackHandler({
      executionId: 'exec-worker-1',
      phase: 'execute',
      taskToken: 'private-sfn-token-secret',
      proposal,
    });
    expect(initOut.status).toBe('WAIT_REGISTERED');
    expect(JSON.stringify(initOut)).not.toContain('private-sfn-token-secret');

    // First callback attempt via signed HS256 JWT: approval consumed, SFN times out -> outbox PENDING_CALLBACK
    const validBearer = `Bearer ${signHs256Jwt(buildJwtPayload())}`;
    const approveOut = await workers.approvalEndpointHandler({
      action: 'approve',
      executionId: 'exec-worker-1',
      authorizationHeader: validBearer,
      proposal,
    });
    expect(approveOut.accepted).toBe(true);
    expect(approveOut.callbackDelivered).toBe(false);
    expect((await store.listPendingOutboxItems(proposal.proposalId)).length).toBe(1);

    // Timer-driven EventBridge Scheduled Event retry discovery (no proposalId/executionId!)
    const timerRetryOut = await workers.retryOutboxDeliveryHandler({
      source: 'aws.events',
      'detail-type': 'Scheduled Event',
    });
    expect(timerRetryOut.deliveredCount).toBe(1);
    expect(sentCommands.length).toBe(1);
    expect(sentCommands[0]?.token).toBe('private-sfn-token-secret');
    expect((await store.listPendingOutboxItems(proposal.proposalId)).length).toBe(0);

    // Lost acknowledgement reconciliation: outbox still PENDING_CALLBACK while privateCallback is already consumed
    await store.putOutboxItemIfAbsent({
      schemaVersion: SCHEMA_VERSION_V1,
      pk: `OUTBOX#${proposal.proposalId}`,
      sk: `ITEM#outbox-lost-ack-1`,
      version: 1,
      outboxId: 'outbox-lost-ack-1',
      phase: 'execute',
      executionId: 'exec-worker-1',
      proposalId: proposal.proposalId,
      proposalDigest: proposal.proposalDigest,
      operationKey: approveOut.operationKey!,
      decision: 'approve',
      taskTokenDigest: (await store.getPrivateCallbackRecord('exec-worker-1', 'execute'))!.tokenDigest,
      deliveryStatus: 'PENDING_CALLBACK',
      attemptCount: 0,
      createdAtUtc: '2026-12-18T22:25:05Z',
      deliveredAtUtc: null,
    });
    const reconciled = await workers.retryOutboxDeliveryHandler({
      source: 'aws.events',
      'detail-type': 'Scheduled Event',
    });
    expect(reconciled.deliveredCount).toBe(0);
    expect(reconciled.reconciledCount).toBe(1);
    expect(sentCommands.length).toBe(1);

    // Authoritative Step Functions execution-history reconciliation when AWS accepted SendTaskSuccess
    // BEFORE local consumePrivateCallbackRecordConditionally persisted
    const histTokenDigest = 'c'.repeat(64);
    await store.putPrivateCallbackRecord({
      schemaVersion: SCHEMA_VERSION_V1,
      pk: 'CALLBACK#exec-aws-hist-1',
      sk: 'PHASE#execute',
      version: 1,
      executionId: 'exec-aws-hist-1',
      phase: 'execute',
      proposalId: proposal.proposalId,
      proposalDigest: proposal.proposalDigest,
      expiresAtUtc: proposal.expiresAtUtc,
      taskToken: 'private-sfn-hist-token',
      tokenDigest: histTokenDigest,
      consumed: false,
      createdAtUtc: '2026-12-18T22:25:05Z',
    });
    const histStoreOutbox = {
      schemaVersion: SCHEMA_VERSION_V1,
      pk: `OUTBOX#${proposal.proposalId}`,
      sk: `ITEM#outbox-hist-ack-1`,
      version: 1,
      outboxId: 'outbox-hist-ack-1',
      phase: 'execute' as const,
      executionId: 'exec-aws-hist-1',
      proposalId: proposal.proposalId,
      proposalDigest: proposal.proposalDigest,
      operationKey: 'op-hist-1',
      decision: 'approve' as const,
      taskTokenDigest: histTokenDigest,
      deliveryStatus: 'PENDING_CALLBACK' as const,
      attemptCount: 0,
      createdAtUtc: '2026-12-18T22:25:06Z',
      deliveredAtUtc: null,
    };
    await store.putOutboxItemIfAbsent(histStoreOutbox);
    const histWorkers = createS02WorkerHandlers({
      store,
      lambdaClient: lambdaTarget,
      callbackClient: {
        ...callbackClient,
        async inspectCallbackDeliveryStatus() {
          return 'delivered';
        },
        async wasCallbackAlreadyAccepted() {
          return true;
        },
      },
      authConfig,
      serviceClock: () => '2026-12-18T22:25:10Z',
      accountAlias: WINTER_FEST_ACCOUNT,
      expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
      region: WINTER_FEST_REGION,
      mutationsEnabled: true,
    });
    const histReconciled = await histWorkers.retryOutboxDeliveryHandler({
      source: 'aws.events',
      'detail-type': 'Scheduled Event',
    });
    expect(histReconciled.reconciledCount).toBe(1);
    expect((await store.getPrivateCallbackRecord('exec-aws-hist-1', 'execute'))?.consumed).toBe(true);

    // Poison item (InvalidToken) is dead-lettered and removed from OUTBOX_PENDING without blocking queue
    const poisonTokenDigest = 'd'.repeat(64);
    await store.putPrivateCallbackRecord({
      schemaVersion: SCHEMA_VERSION_V1,
      pk: 'CALLBACK#exec-poison-1',
      sk: 'PHASE#execute',
      version: 1,
      executionId: 'exec-poison-1',
      phase: 'execute',
      proposalId: proposal.proposalId,
      proposalDigest: proposal.proposalDigest,
      expiresAtUtc: proposal.expiresAtUtc,
      taskToken: 'private-sfn-poison-token',
      tokenDigest: poisonTokenDigest,
      consumed: false,
      createdAtUtc: '2026-12-18T22:25:10Z',
    });
    await store.putOutboxItemIfAbsent({
      schemaVersion: SCHEMA_VERSION_V1,
      pk: `OUTBOX#${proposal.proposalId}`,
      sk: `ITEM#outbox-poison-1`,
      version: 1,
      outboxId: 'outbox-poison-1',
      phase: 'execute',
      executionId: 'exec-poison-1',
      proposalId: proposal.proposalId,
      proposalDigest: proposal.proposalDigest,
      operationKey: 'op-poison-1',
      decision: 'approve',
      taskTokenDigest: poisonTokenDigest,
      deliveryStatus: 'PENDING_CALLBACK',
      attemptCount: 0,
      createdAtUtc: '2026-12-18T22:25:11Z',
      deliveredAtUtc: null,
    });
    const poisonWorkers = createS02WorkerHandlers({
      store,
      lambdaClient: lambdaTarget,
      callbackClient: {
        async sendTaskSuccess() {
          throw Object.assign(new Error('Invalid task token'), { name: 'InvalidToken' });
        },
        async sendTaskFailure() {},
      },
      authConfig,
      serviceClock: () => '2026-12-18T22:25:12Z',
      accountAlias: WINTER_FEST_ACCOUNT,
      expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
      region: WINTER_FEST_REGION,
      mutationsEnabled: true,
    });
    const poisonRes = await poisonWorkers.retryOutboxDeliveryHandler({
      source: 'aws.events',
      'detail-type': 'Scheduled Event',
    });
    expect(poisonRes.deadLetteredCount).toBe(1);
    expect((await store.getOutboxItem('outbox-poison-1'))?.deliveryStatus).toBe('DEAD_LETTERED');
    expect((await store.listAllPendingOutboxItems()).length).toBe(0);

    // Scheduled EventBridge timer contract on scheduledInvestigatorHandler (no resourceId/functionName/funding in event!)
    await store.putTrustedFundingSnapshot(buildFreeFundingDepletionEarlier('2026-12-18T22:15:00Z'));
    const schedWorkers = createS02WorkerHandlers({
      store,
      lambdaClient: lambdaTarget,
      callbackClient,
      authConfig,
      serviceClock: () => '2026-12-18T22:26:00Z',
      accountAlias: WINTER_FEST_ACCOUNT,
      expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
      region: WINTER_FEST_REGION,
      mutationsEnabled: false,
      investigatorConfig: {
        bedrockEnabled: false,
        defaultResourceId: REHEARSAL_LAMBDA_ID,
        defaultFunctionName: 'winter-fest-rehearsal-clip-processor',
        defaultPriceVersion: PRICE_CATALOG_V1.priceVersion,
      },
      telemetryClients: {
        priceCatalog: PRICE_CATALOG_V1,
        metricsClient: {
          async getMetricData() {
            return {
              MetricDataResults: [
                {
                  Id: 'lambda_requests',
                  StatusCode: 'Complete',
                  Timestamps: [new Date('2026-12-18T22:20:00Z')],
                  Values: [1_200_000],
                },
                {
                  Id: 'lambda_duration',
                  StatusCode: 'Complete',
                  Timestamps: [new Date('2026-12-18T22:20:00Z')],
                  Values: [360_000_000],
                },
              ],
            };
          },
        },
        lambdaConfigClient: {
          async getFunctionConfiguration() {
            return {
              FunctionName: 'winter-fest-rehearsal-clip-processor',
              FunctionArn: `arn:aws:lambda:${WINTER_FEST_REGION}:${EXPECTED_ACCOUNT_ID}:function:winter-fest-rehearsal-clip-processor`,
              MemorySize: 1024,
              Architectures: ['x86_64'],
              RevisionId: 'rev-12',
              LastModified: '2026-12-18T21:55:00.000+0000',
            };
          },
          async getFunctionConcurrency() {
            return {};
          },
        },
      },
    });
    const timerInvOut = await schedWorkers.scheduledInvestigatorHandler({
      source: 'aws.events',
      'detail-type': 'Scheduled Event',
    });
    expect(timerInvOut.revision.revision).toBe(1);
    expect(timerInvOut.revision.provenance).toBe('aws-live');
    expect(await store.getInvestigationResult(timerInvOut.revision.incidentId, 1)).not.toBeNull();

    // Cognito provider claim mapping: cognito:groups + cognito:amr=['SOFTWARE_TOKEN_MFA'] + client_id
    const cognitoClaims = verifyInboundIdentityClaims({
      event: {
        version: '2.0',
        body: JSON.stringify({ action: 'approve', executionId: 'exec-worker-1', proposal }),
        requestContext: {
          http: { method: 'POST', path: '/v1/approvals' },
          authorizer: {
            jwt: {
              claims: {
                iss: AUTH_ISSUER,
                client_id: AUTH_AUDIENCE,
                sub: 'operator-winter-fest',
                'cognito:groups': ['credit-guard:approver'],
                'cognito:amr': ['SOFTWARE_TOKEN_MFA'],
                auth_time: Math.floor(Date.parse('2026-12-18T22:25:00Z') / 1000),
                exp: Math.floor(Date.parse('2026-12-19T02:00:00Z') / 1000),
                jti: 'cognito-jti-1',
              },
            },
          },
        },
      },
      authConfig,
      expectedAccountAlias: WINTER_FEST_ACCOUNT,
      expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
    });
    expect(cognitoClaims.roles).toContain('credit-guard:approver');
    expect(cognitoClaims.amr).toContain('mfa');

    // Reject HS256 Bearer tokens when running inside deployed AWS Lambda (AWS_LAMBDA_FUNCTION_NAME set)
    const prevLambdaEnv = process.env['AWS_LAMBDA_FUNCTION_NAME'];
    process.env['AWS_LAMBDA_FUNCTION_NAME'] = 'CreditGuardApprovalEndpointWorker';
    try {
      expect(() =>
        verifyInboundIdentityClaims({
          event: {
            action: 'approve',
            executionId: 'exec-worker-1',
            authorizationHeader: `Bearer ${signHs256Jwt(buildJwtPayload())}`,
          },
          authConfig,
          expectedAccountAlias: WINTER_FEST_ACCOUNT,
          expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
        }),
      ).toThrow(/lacks verified JWT signature|direct unauthenticated invocations are denied/i);
    } finally {
      if (prevLambdaEnv === undefined) {
        delete process.env['AWS_LAMBDA_FUNCTION_NAME'];
      } else {
        process.env['AWS_LAMBDA_FUNCTION_NAME'] = prevLambdaEnv;
      }
    }

    // Single allow-listed ARN + expired 60m arming window blocks mutations even when mutationsEnabled=true
    const expiredArmWorkers = createS02WorkerHandlers({
      store,
      lambdaClient: lambdaTarget,
      callbackClient,
      authConfig,
      serviceClock: () => '2026-12-18T22:25:00Z',
      accountAlias: WINTER_FEST_ACCOUNT,
      expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
      region: WINTER_FEST_REGION,
      mutationsEnabled: true,
      allowedMutationArn: `arn:aws:lambda:${WINTER_FEST_REGION}:${EXPECTED_ACCOUNT_ID}:function:winter-fest-rehearsal-clip-processor`,
      mutationsArmedUntilUtc: '2026-12-18T22:20:00Z', // expired 5 min ago!
    });
    const expiredArmRes = await expiredArmWorkers.executeCapHandler({
      executionId: 'exec-worker-1',
      proposal,
      operationKey: approveOut.operationKey!,
      actorOrPolicyRef: 'operator-winter-fest',
    });
    expect(expiredArmRes.verificationState).toBe('not-attempted');

    // SNS email notification publisher measures delivery delay and never exposes taskToken
    const snsOut = await publishIncidentNotificationViaSns({
      snsClient: {
        async publish() {
          return { messageId: 'sns-msg-1' };
        },
      },
      topicArn: `arn:aws:sns:${WINTER_FEST_REGION}:${EXPECTED_ACCOUNT_ID}:credit-guard-alerts-winter-fest`,
      incident: runLocalReplay().run2PostRehearsal.incident,
      proposal,
      approvalApiUrl: 'https://api.credit-guard.example',
    });
    expect(snsOut.messageId).toBe('sns-msg-1');
    expect(snsOut.authenticatedActionUrl).not.toContain('taskToken');

    // Execute worker runs cap cleanly
    const execRes = await workers.executeCapHandler({
      executionId: 'exec-worker-1',
      proposal,
      operationKey: approveOut.operationKey!,
      actorOrPolicyRef: 'operator-winter-fest',
    });
    expect(execRes.verificationState).toBe('verified-applied');
    expect(execRes.observedAfterConfig?.reservedConcurrentExecutions).toBe(2);

    // Separate undo callback phase + API Gateway JWT authorizer context + undo outbox retry
    await workers.initCallbackHandler({
      executionId: 'exec-worker-1',
      phase: 'undo',
      taskToken: 'private-sfn-undo-token',
      proposal,
    });
    const undoExpectedCurrent = {
      reservedConcurrentExecutions: 2,
      configVersion: execRes.observedAfterConfig!.configVersion,
    };
    const undoRestoreTarget = {
      reservedConcurrentExecutions: null,
      configVersion: execRes.observedBeforeConfig!.configVersion,
    };
    const undoExpiresAt = '2026-12-18T23:25:00Z';
    const undoDigest = createHash('sha256').update(
      canonicalizeUndoForDigest({
        undoProposalId: 'undo-worker-1',
        executionId: 'exec-worker-1',
        originalOperationKey: approveOut.operationKey!,
        originalProposalId: proposal.proposalId,
        originalProposalDigest: proposal.proposalDigest,
        accountAlias: WINTER_FEST_ACCOUNT,
        region: WINTER_FEST_REGION,
        resourceId: REHEARSAL_LAMBDA_ID,
        service: 'aws-lambda',
        action: 'undo-lambda-concurrency-cap',
        dryRun: false,
        expectedCurrentConfig: undoExpectedCurrent,
        restoreTargetConfig: undoRestoreTarget,
        policyVersion: proposal.policyVersion,
        expiresAtUtc: undoExpiresAt,
      }),
    ).digest('hex');
    const undoRequest: UndoRequest = {
      schemaVersion: SCHEMA_VERSION_V1,
      undoProposalId: 'undo-worker-1',
      executionId: 'exec-worker-1',
      originalOperationKey: approveOut.operationKey!,
      originalProposalId: proposal.proposalId,
      originalProposalDigest: proposal.proposalDigest,
      accountAlias: WINTER_FEST_ACCOUNT,
      region: WINTER_FEST_REGION,
      resourceId: REHEARSAL_LAMBDA_ID,
      service: 'aws-lambda',
      action: 'undo-lambda-concurrency-cap',
      dryRun: false,
      expectedCurrentConfig: undoExpectedCurrent,
      restoreTargetConfig: undoRestoreTarget,
      policyVersion: proposal.policyVersion,
      expiresAtUtc: undoExpiresAt,
      undoDigest,
      actor: {
        actorId: 'operator-winter-fest',
        actorType: 'human-operator',
        accountAlias: WINTER_FEST_ACCOUNT,
        expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
        roles: ['credit-guard:undo-operator'],
        authenticatedAtUtc: '2026-12-18T22:00:00Z',
        sessionExpiresAtUtc: '2026-12-19T02:00:00Z',
        mfaVerified: true,
      },
      decidedAtUtc: '2026-12-18T22:25:00Z',
      reason: 'Restore concurrency after backlog verification',
    };
    failFirstSfnCall = true;
    const undoReg = await workers.approvalEndpointHandler({
      action: 'undo',
      executionId: 'exec-worker-1',
      requestContext: {
        authorizer: {
          jwt: {
            claims: buildJwtPayload(),
          },
        },
      },
      undoRequest,
    });
    expect(undoReg.accepted).toBe(true);
    expect(undoReg.callbackDelivered).toBe(false);
    expect((await store.listPendingOutboxItems(undoRequest.undoProposalId)).length).toBe(1);

    const undoRetry = await workers.retryOutboxDeliveryHandler({
      executionId: 'exec-worker-1',
      proposalId: undoRequest.undoProposalId,
    });
    expect(undoRetry.deliveredCount).toBe(1);
    expect(sentCommands[1]?.token).toBe('private-sfn-undo-token');
  });

  it('compiles and evaluates real @cedar-policy/cedar-wasm policies against schema and fails closed on errors', () => {
    const cedarText = buildDefaultCedarPoliciesText({
      policyVersion: POLICY_VERSION,
      accountAlias: WINTER_FEST_ACCOUNT,
      region: WINTER_FEST_REGION,
      resourceId: REHEARSAL_LAMBDA_ID,
      maxConcurrencyCap: 10,
    });
    const compiled = compileCedarPolicyText(cedarText, CREDIT_GUARD_CEDAR_SCHEMA_V1);
    expect(compiled.valid).toBe(true);
    expect(compiled.policyCount).toBeGreaterThanOrEqual(7);

    const permit = evaluateCedarTextPolicies({
      policyText: cedarText,
      request: {
        policySet: null,
        principalType: 'human-operator',
        action: 'set-lambda-concurrency-cap',
        accountAlias: WINTER_FEST_ACCOUNT,
        region: WINTER_FEST_REGION,
        resourceId: REHEARSAL_LAMBDA_ID,
        policyVersion: POLICY_VERSION,
        dryRun: false,
        globalPause: false,
        emergencyBrakeEnabled: true,
        protectionStatus: 'opted-in',
        inProtectedWindow: false,
        optedIn: true,
        requestedConcurrency: 2,
        evaluatedAtUtc: '2026-12-18T22:25:00Z',
      },
    });
    expect(permit.decision).toBe('permit');

    // Explicit forbid beats permit in protected window
    const deniedSlot = evaluateCedarTextPolicies({
      policyText: cedarText,
      request: {
        policySet: null,
        principalType: 'human-operator',
        action: 'set-lambda-concurrency-cap',
        accountAlias: WINTER_FEST_ACCOUNT,
        region: WINTER_FEST_REGION,
        resourceId: REHEARSAL_LAMBDA_ID,
        policyVersion: POLICY_VERSION,
        dryRun: false,
        globalPause: false,
        emergencyBrakeEnabled: true,
        protectionStatus: 'opted-in',
        inProtectedWindow: true,
        optedIn: true,
        requestedConcurrency: 2,
        evaluatedAtUtc: '2026-12-18T19:30:00Z',
      },
    });
    expect(deniedSlot.decision).toBe('deny');

    // Unknown schema attribute & malformed Cedar syntax fail closed via WASM validator
    const badAttr = evaluateCedarTextPolicies({
      policyText: 'permit(principal, action, resource) when { context.unknownAttr == true };',
      request: {
        policySet: null,
        principalType: 'human-operator',
        action: 'set-lambda-concurrency-cap',
        accountAlias: WINTER_FEST_ACCOUNT,
        region: WINTER_FEST_REGION,
        resourceId: REHEARSAL_LAMBDA_ID,
        policyVersion: POLICY_VERSION,
        dryRun: false,
        globalPause: false,
        emergencyBrakeEnabled: true,
        protectionStatus: 'opted-in',
        inProtectedWindow: false,
        optedIn: true,
        requestedConcurrency: 2,
        evaluatedAtUtc: '2026-12-18T22:25:00Z',
      },
    });
    expect(badAttr.decision).toBe('deny');
    expect(badAttr.matchedForbidStatements).toContain('cedar-engine-error');

    expect(() =>
      compileCedarPolicyText('permit(principal == CreditGuard::Principal::"bad", action, resource);'),
    ).toThrow(/Cedar/);
  });

  it('collects live catalog-priced telemetry, requires two queue samples for draining, and enforces kill switch without mutating CONTROL#', async () => {
    const store = new InMemoryDynamoDbResponseStore();
    await seedControlPlane(store);

    expect(() =>
      assertProductionModeConfiguration({
        productionMode: true,
        isSyntheticPayload: true,
      }),
    ).toThrow(/ProductionModeViolation|Synthetic/);

    const metricsClient: CloudWatchMetricsClient = {
      async getMetricData() {
        return {
          MetricDataResults: [
            {
              Id: 'lambda_requests',
              StatusCode: 'Complete',
              Timestamps: [new Date('2026-12-18T22:25:00Z')],
              Values: [10_000],
            },
            {
              Id: 'lambda_duration',
              StatusCode: 'Complete',
              Timestamps: [new Date('2026-12-18T22:25:00Z')],
              Values: [1_000_000],
            },
          ],
        };
      },
    };
    const lambdaConfigClient: LambdaConfigClient = {
      async getFunctionConfiguration() {
        return {
          FunctionName: 'winter-fest-rehearsal-clip-processor',
          FunctionArn: `arn:aws:lambda:${WINTER_FEST_REGION}:${EXPECTED_ACCOUNT_ID}:function:winter-fest-rehearsal-clip-processor`,
          MemorySize: 512,
          Architectures: ['x86_64'],
          RevisionId: 'rev-1',
          LastModified: '2026-12-18T22:00:00.000+0000',
        };
      },
      async getFunctionConcurrency() {
        return { ReservedConcurrentExecutions: 2 };
      },
    };
    let queueDepth = 60;
    const sqsClient: SqsQueueHealthClient = {
      async getQueueAttributes(input) {
        const depth = queueDepth;
        queueDepth = 40;
        return {
          approximateNumberOfMessages: depth,
          approximateAgeOfOldestMessageSeconds: 12,
          observedAtUtc: input.observedAtUtc,
        };
      },
    };

    const telemetryCfg = {
      productionMode: true,
      accountAlias: WINTER_FEST_ACCOUNT,
      expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
      region: WINTER_FEST_REGION,
      resourceId: REHEARSAL_LAMBDA_ID,
      functionName: 'winter-fest-rehearsal-clip-processor',
      maxMetricAgeSeconds: 300,
      maxQueueAgeSeconds: 300,
      queueUrl: `https://sqs.${WINTER_FEST_REGION}.amazonaws.com/${EXPECTED_ACCOUNT_ID}/rehearsal-clips`,
    };

    // First non-zero queue sample cannot claim 'draining' yet (marked 'growing' with warning)
    const sample1 = await collectLiveFollowUpTelemetry({
      config: telemetryCfg,
      store,
      priceCatalog: PRICE_CATALOG_V1,
      metricsClient,
      lambdaConfigClient,
      sqsClient,
      windowStartUtc: '2026-12-18T22:25:00Z',
      windowEndUtc: '2026-12-18T22:30:00Z',
      serviceClock: () => '2026-12-18T22:30:10Z',
    });
    expect(sample1.telemetrySample?.coverageStatus).toBe('complete');
    expect(sample1.telemetrySample?.hourlyBurnUsd).toBeGreaterThan(0);
    expect(sample1.queueSample?.backlogTrend).toBe('growing');
    expect(sample1.warnings.some((w) => w.includes('Single non-zero queue sample'))).toBe(true);

    // Second comparable sample (60 -> 40) proves 'draining'
    const sample2 = await collectLiveFollowUpTelemetry({
      config: telemetryCfg,
      store,
      priceCatalog: PRICE_CATALOG_V1,
      metricsClient,
      lambdaConfigClient,
      sqsClient,
      windowStartUtc: '2026-12-18T22:31:00Z',
      windowEndUtc: '2026-12-18T22:36:00Z',
      serviceClock: () => '2026-12-18T22:36:10Z',
    });
    expect(sample2.queueSample?.backlogTrend).toBe('draining');

    // Kill switch (mutationsEnabled=false) refuses writes without calling putTrustedControlState
    const proposal = buildExecProposal();
    const controlWriteTrap = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === 'putTrustedControlState') {
          return () => {
            throw new Error('KillSwitchViolation: putTrustedControlState must NOT be called');
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const killSwitchWorkers = createS02WorkerHandlers({
      store: controlWriteTrap,
      lambdaClient: new SimulatedAwsLambdaTarget({
        functionName: REHEARSAL_LAMBDA_ID,
        initialReservedConcurrentExecutions: null,
      }),
      callbackClient: {
        async sendTaskSuccess() {},
        async sendTaskFailure() {},
      },
      authConfig: {
        expectedIssuer: AUTH_ISSUER,
        expectedAudience: AUTH_AUDIENCE,
        hmacSha256Secret: AUTH_SECRET,
        trustApiGatewayAuthorizer: true,
      },
      serviceClock: () => '2026-12-18T22:25:00Z',
      accountAlias: WINTER_FEST_ACCOUNT,
      expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
      region: WINTER_FEST_REGION,
      mutationsEnabled: false,
    });
    await expect(
      killSwitchWorkers.executeCapHandler({
        executionId: 'exec-kill-1',
        proposal,
        operationKey: 'op-kill-1',
        actorOrPolicyRef: 'operator-winter-fest',
      }),
    ).resolves.toMatchObject({
      verificationState: 'not-attempted',
    });

    // verifyFollowUpHandler fails closed if telemetryClients is missing
    await expect(
      killSwitchWorkers.verifyFollowUpHandler({
        executionId: 'exec-kill-1',
        incidentId: proposal.incidentId,
        operationKey: 'op-kill-1',
        actorOrPolicyRef: 'operator-winter-fest',
        phase: 'post-cap',
      }),
    ).rejects.toThrow(/MissingTelemetryClients|telemetryClients/i);
  });

  it('walks the synthesized ASL state machine end-to-end against packaged CommonJS workers and Cedar WASM', async () => {
    const req = createRequire(import.meta.url);
    const bundlePath = path.resolve(
      process.cwd(),
      'services/response/dist/lambda-s02-workers/index.js',
    );
    const bundled = req(bundlePath) as Record<string, unknown>;
    for (const fnName of [
      'initCallbackHandler',
      'approvalEndpointHandler',
      'consumeAndLockHandler',
      'executeCapHandler',
      'recoverAmbiguousHandler',
      'verifyFollowUpHandler',
      'executeUndoHandler',
      'scheduledInvestigatorHandler',
    ]) {
      expect(typeof bundled[fnName]).toBe('function');
    }

    const template = synthCreditGuardS02ResponseTemplate({
      accountAlias: WINTER_FEST_ACCOUNT,
      expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
      region: WINTER_FEST_REGION,
      targetFunctionName: 'winter-fest-rehearsal-clip-processor',
    }) as {
      readonly Resources: Record<
        string,
        { readonly Type: string; readonly Properties: Record<string, unknown> }
      >;
    };
    const lambdas = Object.values(template.Resources).filter(
      (r) => r.Type === 'AWS::Lambda::Function',
    );
    // Nine response workers plus the scoped operator-write worker (Dec 20, hosted console parity),
    // which has no API Gateway or Lambda::Permission of its own: only the approval role may invoke it.
    expect(lambdas.length).toBe(10);
    const handlers = lambdas.map((l) => l.Properties['Handler']).sort();
    expect(handlers.filter((h) => h === 'index.operatorWriteHandler')).toHaveLength(1);
    expect(new Set(handlers).size).toBe(10);

    const serialized = JSON.stringify(template);
    expect(serialized).toContain('"Type":"AWS::ApiGatewayV2::Api"');
    expect(serialized).toContain('"Type":"AWS::ApiGatewayV2::Authorizer"');
    expect(serialized).toContain('"AuthorizerType":"JWT"');
    expect(serialized).toContain('"RouteKey":"POST /v1/approvals"');
    expect(serialized).toContain('"Type":"AWS::Cognito::UserPool"');
    expect(serialized).toContain('"Type":"AWS::Events::Rule"');
    expect(serialized).toContain('credit-guard-outbox-retry-');

    // Restricted invocation: ApprovalEndpointWorker Lambda::Permission is scoped to apigateway.amazonaws.com only
    const lambdaPermissions = Object.values(template.Resources).filter(
      (r) => r.Type === 'AWS::Lambda::Permission',
    );
    expect(lambdaPermissions.length).toBeGreaterThanOrEqual(2);
    for (const perm of lambdaPermissions) {
      expect(perm.Properties['Principal']).not.toBe('*');
      expect(perm.Properties['SourceArn']).toBeDefined();
    }

    // IAM LeadingKeys: investigator, executor, and readOnlyWorker deny CALLBACK#* while ApprovalCallbackRole allows it
    const policies = Object.values(template.Resources).filter(
      (r) => r.Type === 'AWS::IAM::Policy',
    );
    const serializedPolicies = JSON.stringify(policies);
    expect(serializedPolicies).toContain('DenyCallbackTokenAccessOnInvestigator');
    expect(serializedPolicies).toContain('DenyCallbackTokenAccessOnExecutor');
    expect(serializedPolicies).toContain('DenyCallbackTokenAccessOnReadOnlyWorker');
    expect(serializedPolicies).toContain('DenyCallbackTokenAccessOnControlPlaneAdmin');

    // Build ASL definition directly and walk all states with live in-process workers
    const asl = buildS02ApprovalStateMachineDefinition({
      initCallbackArn: 'arn:aws:lambda:us-east-1:111122223333:function:initCallback',
      consumeApprovalArn: 'arn:aws:lambda:us-east-1:111122223333:function:consumeAndLock',
      executeActionArn: 'arn:aws:lambda:us-east-1:111122223333:function:executeCap',
      recoverAmbiguousArn: 'arn:aws:lambda:us-east-1:111122223333:function:recoverAmbiguous',
      verifyFollowUpArn: 'arn:aws:lambda:us-east-1:111122223333:function:verifyFollowUp',
      undoActionArn: 'arn:aws:lambda:us-east-1:111122223333:function:executeUndo',
    }) as {
      StartAt: string;
      States: Record<string, Record<string, unknown>>;
    };

    expect(asl.StartAt).toBe('WaitForApprovalCallback');
    expect(asl.States['WaitForApprovalCallback']?.['Resource']).toBe(
      'arn:aws:states:::lambda:invoke.waitForTaskToken',
    );
    expect(asl.States['WaitForSettledMetrics']?.['Type']).toBe('Wait');
    expect(asl.States['WaitForSettledPostUndoWork']?.['Type']).toBe('Wait');
    expect(asl.States['VerifyPostUndoWork']?.['Type']).toBe('Task');

    // Execute happy-path ASL state transitions using real workers
    const store = new InMemoryDynamoDbResponseStore();
    await seedControlPlane(store);
    const proposal = buildExecProposal();
    const lambdaTarget = new SimulatedAwsLambdaTarget({
      functionName: REHEARSAL_LAMBDA_ID,
      initialReservedConcurrentExecutions: null,
    });
    let queueToggle = 0;
    let clockUtc = '2026-12-18T22:30:00Z';
    const workers = createS02WorkerHandlers({
      store,
      lambdaClient: lambdaTarget,
      callbackClient: {
        async sendTaskSuccess() {},
        async sendTaskFailure() {},
      },
      authConfig: {
        expectedIssuer: AUTH_ISSUER,
        expectedAudience: AUTH_AUDIENCE,
        hmacSha256Secret: AUTH_SECRET,
        trustApiGatewayAuthorizer: true,
      },
      telemetryClients: {
        priceCatalog: PRICE_CATALOG_V1,
        queueUrlResolver: (queueName) =>
          `https://sqs.${WINTER_FEST_REGION}.amazonaws.com/${EXPECTED_ACCOUNT_ID}/${queueName}`,
        metricsClient: {
          async getMetricData(input) {
            const ts = input.StartTime ?? new Date(clockUtc);
            return {
              MetricDataResults: [
                {
                  Id: 'lambda_requests',
                  StatusCode: 'Complete',
                  Timestamps: [ts],
                  Values: [queueToggle === 0 ? 10_000 : 1_000],
                },
                {
                  Id: 'lambda_duration',
                  StatusCode: 'Complete',
                  Timestamps: [ts],
                  Values: [queueToggle === 0 ? 1_000_000 : 100_000],
                },
              ],
            };
          },
        },
        lambdaConfigClient: {
          async getFunctionConfiguration() {
            return {
              FunctionName: 'winter-fest-rehearsal-clip-processor',
              FunctionArn: `arn:aws:lambda:${WINTER_FEST_REGION}:${EXPECTED_ACCOUNT_ID}:function:winter-fest-rehearsal-clip-processor`,
              MemorySize: 512,
              Architectures: ['x86_64'],
              RevisionId: 'rev-1',
              LastModified: '2026-12-18T22:00:00.000+0000',
            };
          },
          async getFunctionConcurrency() {
            return {
              ReservedConcurrentExecutions:
                lambdaTarget.currentStateSnapshot('2026-12-18T22:30:00Z')
                  .reservedConcurrentExecutions ?? undefined,
            };
          },
        },
        sqsClient: {
          async getQueueAttributes(input) {
            queueToggle += 1;
            return {
              approximateNumberOfMessages: queueToggle <= 1 ? 50 : 0,
              approximateAgeOfOldestMessageSeconds: queueToggle <= 1 ? 10 : 0,
              observedAtUtc: input.observedAtUtc,
            };
          },
        },
      },
      serviceClock: () => clockUtc,
      accountAlias: WINTER_FEST_ACCOUNT,
      expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
      region: WINTER_FEST_REGION,
      mutationsEnabled: true,
      allowedMutationArn: `arn:aws:lambda:${WINTER_FEST_REGION}:${EXPECTED_ACCOUNT_ID}:function:winter-fest-rehearsal-clip-processor`,
      mutationsArmedAtUtc: '2026-12-18T22:00:00Z',
      mutationsArmedUntilUtc: '2026-12-18T22:55:00Z',
    });

    const executionId = 'exec-asl-walk-1';
    const bearer = `Bearer ${signHs256Jwt(buildJwtPayload())}`;

    // WaitForApprovalCallback -> initCallbackHandler + API Gateway HTTP API v2 body normalization
    await workers.initCallbackHandler({
      executionId,
      phase: 'execute',
      taskToken: 'asl-token-1',
      proposal,
    });
    // Reject forged sessionClaims inside HTTP body
    await expect(
      workers.approvalEndpointHandler({
        version: '2.0',
        body: JSON.stringify({
          action: 'approve',
          executionId,
          proposal,
          sessionClaims: buildJwtPayload(),
        }),
        requestContext: {
          http: { method: 'POST', path: '/v1/approvals' },
          authorizer: { jwt: { claims: buildJwtPayload() } },
        },
      }),
    ).rejects.toThrow(/ForgedBodyClaimsRejected|sessionClaims/i);

    const approved = await workers.approvalEndpointHandler({
      version: '2.0',
      isBase64Encoded: true,
      body: Buffer.from(
        JSON.stringify({ action: 'approve', executionId, proposal }),
        'utf8',
      ).toString('base64'),
      headers: { authorization: bearer },
      requestContext: {
        http: { method: 'POST', path: '/v1/approvals' },
        authorizer: { jwt: { claims: buildJwtPayload() } },
      },
    });
    expect(approved.accepted).toBe(true);

    // ConsumeApprovalAndLock -> CheckExecuteOutcome
    const consumeRes = await workers.consumeAndLockHandler({
      executionId,
      proposal,
      operationKey: approved.operationKey!,
      actorOrPolicyRef: 'operator-winter-fest',
    });
    expect(consumeRes.preCheckOutcome).toBe('PERMIT');

    // ExecuteCatalogAction -> VerifyRecoveryOutcome
    const execRes = await workers.executeCapHandler({
      executionId,
      proposal,
      operationKey: approved.operationKey!,
      actorOrPolicyRef: 'operator-winter-fest',
    });
    expect(execRes.verificationState).toBe('verified-applied');

    // Seed pre-action baseline telemetry recorded strictly BEFORE op.createdAtUtc (22:25:00Z)
    await store.putLiveTelemetrySample({
      accountAlias: WINTER_FEST_ACCOUNT,
      region: WINTER_FEST_REGION,
      resourceId: REHEARSAL_LAMBDA_ID,
      observedAtUtc: '2026-12-18T22:24:00Z',
      windowEndUtc: '2026-12-18T22:24:00Z',
      intervalDurationSeconds: 60,
      maxAgeSeconds: 900,
      coverageStatus: 'complete',
      hourlyBurnUsd: 30.12,
    });

    // WaitForSettledMetrics -> VerifyPostActionAndBacklog -> EvaluatePostCapVerification
    clockUtc = '2026-12-18T22:31:05Z';
    const postCap1 = await workers.verifyFollowUpHandler({
      executionId,
      incidentId: proposal.incidentId,
      operationKey: approved.operationKey!,
      actorOrPolicyRef: 'operator-winter-fest',
      phase: 'post-cap',
    });
    expect(postCap1.incidentOutcomeStatus).toBe('open-backlog-growing');

    // AwaitingExplicitUndo -> ExecuteUndoAction
    await workers.initCallbackHandler({
      executionId,
      phase: 'undo',
      taskToken: 'asl-undo-token-1',
      proposal,
    });
    const undoAslExpectedCurrent = {
      reservedConcurrentExecutions: 2,
      configVersion: execRes.observedAfterConfig!.configVersion,
    };
    const undoAslRestoreTarget = {
      reservedConcurrentExecutions: null,
      configVersion: execRes.observedBeforeConfig!.configVersion,
    };
    const undoAslExpiresAt = '2026-12-18T23:30:00Z';
    const undoAslDigest = createHash('sha256').update(
      canonicalizeUndoForDigest({
        undoProposalId: 'undo-asl-1',
        executionId,
        originalOperationKey: approved.operationKey!,
        originalProposalId: proposal.proposalId,
        originalProposalDigest: proposal.proposalDigest,
        accountAlias: WINTER_FEST_ACCOUNT,
        region: WINTER_FEST_REGION,
        resourceId: REHEARSAL_LAMBDA_ID,
        service: 'aws-lambda',
        action: 'undo-lambda-concurrency-cap',
        dryRun: false,
        expectedCurrentConfig: undoAslExpectedCurrent,
        restoreTargetConfig: undoAslRestoreTarget,
        policyVersion: proposal.policyVersion,
        expiresAtUtc: undoAslExpiresAt,
      }),
    ).digest('hex');
    const undoReq: UndoRequest = {
      schemaVersion: SCHEMA_VERSION_V1,
      undoProposalId: 'undo-asl-1',
      executionId,
      originalOperationKey: approved.operationKey!,
      originalProposalId: proposal.proposalId,
      originalProposalDigest: proposal.proposalDigest,
      accountAlias: WINTER_FEST_ACCOUNT,
      region: WINTER_FEST_REGION,
      resourceId: REHEARSAL_LAMBDA_ID,
      service: 'aws-lambda',
      action: 'undo-lambda-concurrency-cap',
      dryRun: false,
      expectedCurrentConfig: undoAslExpectedCurrent,
      restoreTargetConfig: undoAslRestoreTarget,
      policyVersion: proposal.policyVersion,
      expiresAtUtc: undoAslExpiresAt,
      undoDigest: undoAslDigest,
      actor: {
        actorId: 'operator-winter-fest',
        actorType: 'human-operator',
        accountAlias: WINTER_FEST_ACCOUNT,
        expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
        roles: ['credit-guard:undo-operator'],
        authenticatedAtUtc: '2026-12-18T22:00:00Z',
        sessionExpiresAtUtc: '2026-12-19T02:00:00Z',
        mfaVerified: true,
      },
      decidedAtUtc: '2026-12-18T22:30:00Z',
      reason: 'Restore concurrency after backlog growth',
    };
    const undoBearer = `Bearer ${signHs256Jwt(
      buildJwtPayload({
        auth_time: Math.floor(Date.parse('2026-12-18T22:31:00Z') / 1000),
        jti: 'jti-undo-reauth',
      }),
    )}`;
    const undoReg = await workers.approvalEndpointHandler({
      action: 'undo',
      executionId,
      authorizationHeader: undoBearer,
      undoRequest: undoReq,
    });
    expect(undoReg.accepted).toBe(true);

    const undoExecRes = await workers.executeUndoHandler({
      executionId,
      undoRequest: undoReq,
    });
    expect(undoExecRes.verificationState).toBe('verified-applied');

    // WaitForSettledPostUndoWork -> VerifyPostUndoWork -> EvaluatePostUndoVerification -> Completed
    clockUtc = '2026-12-18T22:32:10Z';
    const postUndo = await workers.verifyFollowUpHandler({
      executionId,
      incidentId: proposal.incidentId,
      operationKey: undoExecRes.operationKey,
      actorOrPolicyRef: 'operator-winter-fest',
      phase: 'post-undo',
    });
    expect(postUndo.incidentOutcomeStatus).toBe('recovered');
  });
});
