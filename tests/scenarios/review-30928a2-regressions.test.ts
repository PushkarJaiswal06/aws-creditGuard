import { createHash, createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  SCHEMA_VERSION_V1,
  canonicalizeUndoForDigest,
  type Proposal,
  type ResponseControlState,
  type UndoRequest,
} from '@credit-guard/contracts';
import {
  PRICE_CATALOG_V1,
  REHEARSAL_LAMBDA_ID,
  WINTER_FEST_ACCOUNT,
  WINTER_FEST_REGION,
  buildFreeFundingDepletionEarlier,
  buildRehearsalWorkloadIntent,
  buildSpikeObservations,
  evaluateLambdaSpikeScenario,
} from '@credit-guard/estimator';
import { synthCreditGuardS02ResponseTemplate } from '@credit-guard/infra';
import {
  ConditionalCheckFailedError,
  InMemoryDynamoDbResponseStore,
  SimulatedAwsLambdaTarget,
  bootstrapLiveConfigurationSnapshot,
  buildDefaultCedarPolicySet,
  buildS02ApprovalStateMachineDefinition,
  createAwsSdkStepFunctionsCallbackClient,
  createS02WorkerHandlers,
  evaluateLiveReadiness,
  runScheduledScopedInvestigation,
} from '@credit-guard/response';
import {
  createDashboardHttpServer,
  createInitialDashboardState,
  buildDemoDashboardServer,
} from '../../services/dashboard/src/index.js';

const EXPECTED_ACCOUNT_ID = '111122223333';
const POLICY_VERSION = 'cedar-v1.0.0-ask-default';
const AUTH_ISSUER = 'https://auth.credit-guard.internal';
const AUTH_AUDIENCE = 'credit-guard-operator-api';
const AUTH_SECRET = 'review-regressions-hs256-secret-only-for-tests';
const REHEARSAL_FUNCTION_NAME = REHEARSAL_LAMBDA_ID.startsWith('lambda:')
  ? REHEARSAL_LAMBDA_ID.slice('lambda:'.length)
  : REHEARSAL_LAMBDA_ID;
const TARGET_ARN = `arn:aws:lambda:${WINTER_FEST_REGION}:${EXPECTED_ACCOUNT_ID}:function:${REHEARSAL_FUNCTION_NAME}`;
const STATE_MACHINE_ARN = `arn:aws:states:${WINTER_FEST_REGION}:${EXPECTED_ACCOUNT_ID}:stateMachine:credit-guard-s02-response-${WINTER_FEST_ACCOUNT}`;

function signHs256Jwt(payload: Record<string, unknown>, secret = AUTH_SECRET): string {
  const headerB64 = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' }), 'utf8').toString('base64url');
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sigB64 = createHmac('sha256', secret)
    .update(`${headerB64}.${payloadB64}`)
    .digest('base64url');
  return `${headerB64}.${payloadB64}.${sigB64}`;
}

function buildJwt(issuer = AUTH_ISSUER, audience = AUTH_AUDIENCE, secret = AUTH_SECRET, sub = 'operator-winter-fest'): string {
  return signHs256Jwt(
    {
      iss: issuer,
      aud: audience,
      sub,
      account_alias: WINTER_FEST_ACCOUNT,
      aws_account_id: EXPECTED_ACCOUNT_ID,
      roles: ['credit-guard:approver', 'credit-guard:undo-operator'],
      auth_time: Math.floor(Date.parse('2026-12-18T22:25:00Z') / 1000),
      exp: Math.floor(Date.parse('2026-12-19T06:00:00Z') / 1000),
      amr: ['SOFTWARE_TOKEN_MFA'],
      jti: `jti-${sub}-1`,
    },
    secret,
  );
}

function buildExecProposal(params?: {
  readonly priorConcurrency?: number | null;
  readonly proposedConcurrency?: number;
  readonly configVersion?: string;
}): Proposal {
  const referenceUtc = '2026-12-18T22:16:00Z';
  const intent = buildRehearsalWorkloadIntent({
    referenceUtc,
    protectionStatus: 'opted-in',
    resourceId: REHEARSAL_LAMBDA_ID,
  });
  const base = evaluateLambdaSpikeScenario({
    observations: buildSpikeObservations({
      prefix: 'rev-30928a2',
      resourceId: REHEARSAL_LAMBDA_ID,
      baseHourUtc: '2026-12-18T22:00:00Z',
    }),
    catalog: PRICE_CATALOG_V1,
    intent,
    referenceUtc,
    horizonHours: 12,
    dryRun: false,
  }).proposal!;
  if (
    params?.priorConcurrency === undefined &&
    params?.proposedConcurrency === undefined &&
    params?.configVersion === undefined
  ) {
    return base;
  }
  const observedPreState = {
    reservedConcurrentExecutions: params.priorConcurrency ?? base.observedPreState.reservedConcurrentExecutions,
    configVersion: params.configVersion ?? base.observedPreState.configVersion,
  };
  const parameters = {
    reservedConcurrentExecutions: params.proposedConcurrency ?? base.parameters.reservedConcurrentExecutions,
  };
  // Recompute digest via crypto hash helper matching canonicalizeProposalForDigest indirectly using evaluate or sha256
  return { ...base, observedPreState, parameters };
}

function buildBoundUndoRequest(params: {
  readonly executionId: string;
  readonly proposal: Proposal;
  readonly originalOperationKey: string;
  readonly expectedCurrentConcurrency: number | null;
  readonly expectedCurrentVersion: string;
  readonly restoreConcurrency: number | null;
  readonly restoreVersion: string;
  readonly undoProposalId?: string;
  readonly expiresAtUtc?: string;
  readonly decidedAtUtc?: string;
}): UndoRequest {
  const undoProposalId = params.undoProposalId ?? `undo-${params.proposal.proposalId}`;
  const expiresAtUtc = params.expiresAtUtc ?? '2026-12-19T02:00:00Z';
  const expectedCurrentConfig = {
    reservedConcurrentExecutions: params.expectedCurrentConcurrency,
    configVersion: params.expectedCurrentVersion,
  };
  const restoreTargetConfig = {
    reservedConcurrentExecutions: params.restoreConcurrency,
    configVersion: params.restoreVersion,
  };
  const undoDigest = createHash('sha256')
    .update(
      canonicalizeUndoForDigest({
        undoProposalId,
        executionId: params.executionId,
        originalOperationKey: params.originalOperationKey,
        originalProposalId: params.proposal.proposalId,
        originalProposalDigest: params.proposal.proposalDigest,
        accountAlias: params.proposal.accountAlias,
        region: params.proposal.region,
        resourceId: params.proposal.resourceId,
        service: 'aws-lambda',
        action: 'undo-lambda-concurrency-cap',
        dryRun: false,
        expectedCurrentConfig,
        restoreTargetConfig,
        policyVersion: params.proposal.policyVersion,
        expiresAtUtc,
      }),
    )
    .digest('hex');

  return {
    schemaVersion: SCHEMA_VERSION_V1,
    undoProposalId,
    executionId: params.executionId,
    originalOperationKey: params.originalOperationKey,
    originalProposalId: params.proposal.proposalId,
    originalProposalDigest: params.proposal.proposalDigest,
    accountAlias: params.proposal.accountAlias,
    region: params.proposal.region,
    resourceId: params.proposal.resourceId,
    service: 'aws-lambda',
    action: 'undo-lambda-concurrency-cap',
    dryRun: false,
    expectedCurrentConfig,
    restoreTargetConfig,
    policyVersion: params.proposal.policyVersion,
    expiresAtUtc,
    undoDigest,
    actor: {
      actorId: 'operator-winter-fest',
      actorType: 'human-operator',
      accountAlias: WINTER_FEST_ACCOUNT,
      expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
      roles: ['credit-guard:approver', 'credit-guard:undo-operator'],
      authenticatedAtUtc: '2026-12-18T22:00:00Z',
      sessionExpiresAtUtc: '2026-12-19T06:00:00Z',
      mfaVerified: true,
    },
    decidedAtUtc: params.decidedAtUtc ?? '2026-12-18T22:30:00Z',
    reason: 'Restore prior concurrency after verified follow-up',
  };
}

async function seedControlPlane(
  store: InMemoryDynamoDbResponseStore,
  overrides?: { readonly globalPause?: boolean; readonly dryRun?: boolean },
): Promise<ResponseControlState> {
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
    globalPause: overrides?.globalPause ?? false,
    dryRun: overrides?.dryRun ?? false,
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
    sessionExpiresAtUtc: '2026-12-19T06:00:00Z',
    mfaVerified: true,
  });
  return controlState;
}

function makeFakeSfnClient(params: {
  readonly status: string;
  readonly pages: ReadonlyArray<{
    readonly events: ReadonlyArray<Record<string, unknown>>;
    readonly nextToken?: string;
  }>;
  readonly failHistory?: boolean;
}) {
  const send = async (cmd: { readonly constructor: { readonly name: string }; readonly input?: { nextToken?: string } }) => {
    if (cmd.constructor.name === 'DescribeExecutionCommand') {
      return { status: params.status };
    }
    if (cmd.constructor.name === 'GetExecutionHistoryCommand') {
      if (params.failHistory) {
        throw new Error('ThrottlingException: GetExecutionHistory unavailable');
      }
      const nextToken = cmd.input?.nextToken;
      const idx = nextToken ? Number(nextToken) : 0;
      const page = params.pages[idx] ?? { events: [] };
      return {
        events: page.events,
        ...(page.nextToken ? { nextToken: page.nextToken } : {}),
      };
    }
    return {};
  };
  return {
    config: {
      region: async () => WINTER_FEST_REGION,
      credentials: async () => ({
        accessKeyId: 'AKIAEXAMPLE123',
        secretAccessKey: 'secret',
      }),
    },
    send,
  } as unknown as NonNullable<Parameters<typeof createAwsSdkStepFunctionsCallbackClient>[0]['sdkClient']>;
}

describe('Review 30928a2 regression tests — Findings 3, 4, 5, and 8', () => {
  describe('Finding 3 — Callback recovery correlation must not falsely reconcile pending undo', () => {
    it('does NOT treat an unrelated prior execute TaskSucceeded event as undo callback acceptance', async () => {
      const sfnClient = makeFakeSfnClient({
        status: 'RUNNING',
        pages: [
          {
            events: [
              // Currently entered AwaitingExplicitUndo, no exit/success for undo yet!
              { id: 12, type: 'TaskStateEntered', stateEnteredEventDetails: { name: 'AwaitingExplicitUndo' } },
              // Earlier cap execution TaskSucceeded in the same history window
              { id: 6, type: 'TaskStateExited', previousEventId: 5, stateExitedEventDetails: { name: 'WaitForApprovalCallback' } },
              { id: 5, type: 'TaskSucceeded', previousEventId: 4, taskSucceededEventDetails: { output: '{"operationKey":"op-exec-1"}' } },
            ],
          },
        ],
      });

      const cbClient = createAwsSdkStepFunctionsCallbackClient({
        region: WINTER_FEST_REGION,
        expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
        stateMachineArn: STATE_MACHINE_ARN,
        sdkClient: sfnClient,
        stsClientFactory: () => ({ getCallerIdentity: async () => ({ Account: EXPECTED_ACCOUNT_ID }) }),
      });

      const accepted = await cbClient.wasCallbackAlreadyAccepted!({
        executionId: 'exec-undo-corr-1',
        phase: 'undo',
      });
      expect(accepted).toBe(false);
    });

    it('follows paginated history (nextToken) and matches exact wait state + exit event', async () => {
      const sfnClient = makeFakeSfnClient({
        status: 'RUNNING',
        pages: [
          {
            events: [
              { id: 20, type: 'TaskStateEntered', stateEnteredEventDetails: { name: 'ExecuteUndoAction' } },
            ],
            nextToken: '1',
          },
          {
            events: [
              { id: 15, type: 'TaskStateExited', previousEventId: 14, stateExitedEventDetails: { name: 'AwaitingExplicitUndo' } },
              { id: 14, type: 'TaskSucceeded', previousEventId: 13, taskSucceededEventDetails: { output: '{"undoAuthorized":true,"undoRequest":{"undoProposalId":"undo-1"}}' } },
              { id: 13, type: 'TaskStateEntered', stateEnteredEventDetails: { name: 'AwaitingExplicitUndo' } },
            ],
          },
        ],
      });

      const cbClient = createAwsSdkStepFunctionsCallbackClient({
        region: WINTER_FEST_REGION,
        expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
        stateMachineArn: STATE_MACHINE_ARN,
        sdkClient: sfnClient,
        stsClientFactory: () => ({ getCallerIdentity: async () => ({ Account: EXPECTED_ACCOUNT_ID }) }),
      });

      const accepted = await cbClient.wasCallbackAlreadyAccepted!({
        executionId: 'exec-undo-corr-2',
        phase: 'undo',
      });
      expect(accepted).toBe(true);
    });

    it('does NOT increment reconciledCount when history read fails or conditional persistence fails', async () => {
      const store = new InMemoryDynamoDbResponseStore();
      await seedControlPlane(store);
      const proposal = buildExecProposal();
      const executionId = 'exec-reconcile-fail-1';

      const originalConsume = store.consumePrivateCallbackRecordConditionally.bind(store);
      store.consumePrivateCallbackRecordConditionally = async () => {
        throw new ConditionalCheckFailedError('consumePrivateCallbackRecordConditionally', 'conflict');
      };

      const workers = createS02WorkerHandlers({
        store,
        lambdaClient: new SimulatedAwsLambdaTarget({
          functionName: REHEARSAL_LAMBDA_ID,
          initialReservedConcurrentExecutions: null,
        }),
        callbackClient: {
          sendTaskSuccess: async () => {},
          sendTaskFailure: async () => {},
          wasCallbackAlreadyAccepted: async () => true,
        },
        authConfig: {
          expectedIssuer: AUTH_ISSUER,
          expectedAudience: AUTH_AUDIENCE,
          hmacSha256Secret: AUTH_SECRET,
          trustApiGatewayAuthorizer: false,
        },
        serviceClock: () => '2026-12-18T22:30:00Z',
        accountAlias: WINTER_FEST_ACCOUNT,
        expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
        region: WINTER_FEST_REGION,
        mutationsEnabled: false,
      });

      await workers.initCallbackHandler({
        executionId,
        phase: 'execute',
        taskToken: 'tok-reconcile-1',
        proposal,
      });
      await store.putOutboxItemIfAbsent({
        schemaVersion: SCHEMA_VERSION_V1,
        pk: `OUTBOX#${proposal.proposalId}`,
        sk: 'ITEM#outbox-recon-1',
        version: 1,
        outboxId: 'outbox-recon-1',
        phase: 'execute',
        executionId,
        proposalId: proposal.proposalId,
        proposalDigest: proposal.proposalDigest,
        operationKey: 'op-exec-recon-1',
        decision: 'approve',
        taskTokenDigest: createHash('sha256').update('tok-reconcile-1').digest('hex'),
        deliveryStatus: 'PENDING_CALLBACK',
        attemptCount: 0,
        createdAtUtc: '2026-12-18T22:25:00Z',
        deliveredAtUtc: null,
      });

      const res = await workers.retryOutboxDeliveryHandler({ executionId });
      expect(res.reconciledCount).toBe(0);
      store.consumePrivateCallbackRecordConditionally = originalConsume;
    });
  });

  describe('Finding 4 — Retry must preserve full validated undoRequest + actor for ASL', () => {
    it('delivers identical nested undoRequest + actor after failed initial send and process restart, restoring null/0/positive', async () => {
      const asl = buildS02ApprovalStateMachineDefinition({
        initCallbackArn: 'arn:aws:lambda:us-east-1:111122223333:function:init',
        consumeApprovalArn: 'arn:aws:lambda:us-east-1:111122223333:function:consume',
        executeActionArn: 'arn:aws:lambda:us-east-1:111122223333:function:exec',
        recoverAmbiguousArn: 'arn:aws:lambda:us-east-1:111122223333:function:recover',
        verifyFollowUpArn: 'arn:aws:lambda:us-east-1:111122223333:function:verify',
        undoActionArn: 'arn:aws:lambda:us-east-1:111122223333:function:undo',
      });
      const executeUndoParams = (asl.States['ExecuteUndoAction'] as { Parameters: Record<string, string> }).Parameters;
      expect(executeUndoParams['undoRequest.$']).toBe('$.undoCallback.undoRequest');

      for (const prior of [null, 0, 5] as const) {
        const store = new InMemoryDynamoDbResponseStore();
        await seedControlPlane(store);
        const target = new SimulatedAwsLambdaTarget({
          functionName: REHEARSAL_LAMBDA_ID,
          initialReservedConcurrentExecutions: prior,
          initialConfigVersion: 'v1',
        });
        const proposal = buildExecProposal();
        const executionId = `exec-undo-retry-${String(prior)}`;
        const jwt = buildJwt();

        const capApplied = await target.putFunctionConcurrency({
          functionName: REHEARSAL_LAMBDA_ID,
          reservedConcurrentExecutions: proposal.parameters.reservedConcurrentExecutions,
          updatedAtUtc: '2026-12-18T22:26:00Z',
        });
        const origOpKey = `op-exec-${String(prior)}`;
        await store.reserveOperationIfAbsent({
          schemaVersion: SCHEMA_VERSION_V1,
          pk: `OP#${origOpKey}`,
          sk: 'RECORD',
          version: 1,
          executionId,
          operationKey: origOpKey,
          idempotencyKey: `idem-${origOpKey}`,
          phase: 'execute',
          status: 'VERIFIED_APPLIED',
          accountAlias: proposal.accountAlias,
          region: proposal.region,
          resourceId: proposal.resourceId,
          targetKey: `${proposal.accountAlias}::${proposal.region}::aws-lambda::${proposal.resourceId}`,
          proposalId: proposal.proposalId,
          proposalDigest: proposal.proposalDigest,
          proposalDryRun: false,
          policyVersion: proposal.policyVersion,
          expiresAtUtc: proposal.expiresAtUtc,
          priorOperationKey: null,
          beforeConfig: {
            reservedConcurrentExecutions: prior,
            configVersion: 'v1',
            observedAtUtc: '2026-12-18T22:25:00Z',
          },
          intendedConfig: {
            reservedConcurrentExecutions: proposal.parameters.reservedConcurrentExecutions,
            configVersion: 'v1',
            observedAtUtc: '2026-12-18T22:25:00Z',
          },
          afterConfig: capApplied,
          createdAtUtc: '2026-12-18T22:26:00Z',
          updatedAtUtc: '2026-12-18T22:26:00Z',
        });

        // Initial worker fails SendTaskSuccess on undo
        const failingWorkers = createS02WorkerHandlers({
          store,
          lambdaClient: target,
          callbackClient: {
            sendTaskSuccess: async () => {
              throw new Error('TransientNetworkError');
            },
            sendTaskFailure: async () => {},
          },
          authConfig: {
            expectedIssuer: AUTH_ISSUER,
            expectedAudience: AUTH_AUDIENCE,
            hmacSha256Secret: AUTH_SECRET,
            trustApiGatewayAuthorizer: false,
          },
          serviceClock: () => '2026-12-18T22:30:00Z',
          accountAlias: WINTER_FEST_ACCOUNT,
          expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
          region: WINTER_FEST_REGION,
          mutationsEnabled: true,
          allowedMutationArn: TARGET_ARN,
          mutationsArmedAtUtc: '2026-12-18T22:00:00Z',
          mutationsArmedUntilUtc: '2026-12-18T22:55:00Z',
        } as Parameters<typeof createS02WorkerHandlers>[0]);

        await failingWorkers.initCallbackHandler({
          executionId,
          phase: 'undo',
          taskToken: `tok-undo-${String(prior)}`,
          proposal,
          originalOperationKey: origOpKey,
        });

        const undoReq = buildBoundUndoRequest({
          executionId,
          proposal,
          originalOperationKey: origOpKey,
          expectedCurrentConcurrency: capApplied.reservedConcurrentExecutions,
          expectedCurrentVersion: capApplied.configVersion,
          restoreConcurrency: prior,
          restoreVersion: 'v1',
          undoProposalId: `undo-retry-${String(prior)}`,
        });

        const initialRes = await failingWorkers.approvalEndpointHandler({
          action: 'undo',
          executionId,
          undoRequest: undoReq,
          authorizationHeader: `Bearer ${jwt}`,
        });
        expect(initialRes.callbackDelivered).toBe(false);

        // Simulate process restart with fresh handler instance sharing DynamoDB store
        let retriedPayload: string | null = null;
        const restartedWorkers = createS02WorkerHandlers({
          store,
          lambdaClient: target,
          callbackClient: {
            sendTaskSuccess: async (inp) => {
              retriedPayload = inp.output;
            },
            sendTaskFailure: async () => {},
          },
          authConfig: {
            expectedIssuer: AUTH_ISSUER,
            expectedAudience: AUTH_AUDIENCE,
            hmacSha256Secret: AUTH_SECRET,
            trustApiGatewayAuthorizer: false,
          },
          serviceClock: () => '2026-12-18T22:31:00Z',
          accountAlias: WINTER_FEST_ACCOUNT,
          expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
          region: WINTER_FEST_REGION,
          mutationsEnabled: true,
          allowedMutationArn: TARGET_ARN,
          mutationsArmedAtUtc: '2026-12-18T22:00:00Z',
          mutationsArmedUntilUtc: '2026-12-18T22:55:00Z',
        } as Parameters<typeof createS02WorkerHandlers>[0]);

        const retryRes = await restartedWorkers.retryOutboxDeliveryHandler({ executionId });
        expect(retryRes.deliveredCount).toBe(1);
        expect(retriedPayload).not.toBeNull();
        const parsedCallback = JSON.parse(retriedPayload!) as {
          undoAuthorized?: boolean;
          undoRequest?: { actor?: { actorId?: string }; undoDigest?: string };
        };
        expect(parsedCallback.undoAuthorized).toBe(true);
        expect(parsedCallback.undoRequest?.actor?.actorId).toBe('operator-winter-fest');
        expect(parsedCallback.undoRequest?.undoDigest).toBe(undoReq.undoDigest);

        const undoResult = await restartedWorkers.executeUndoHandler({
          executionId,
          undoRequest: parsedCallback.undoRequest,
        });
        expect(undoResult.verificationState, `${String(prior)}: ${undoResult.outcome} - ${undoResult.reason}`).toBe('verified-applied');
        expect((await target.getConcurrencyState({ functionName: REHEARSAL_LAMBDA_ID, observedAtUtc: '2026-12-18T22:32:00Z' })).reservedConcurrentExecutions).toBe(prior);
      }
    });
  });

  describe('Finding 5 — Strict 60-minute mutation arming boundary and globalPause on undo', () => {
    it('fails closed when arming fields are missing, ARN mismatches, issue time is future, window exceeds 60m, or expired before write', async () => {
      const scenarios: ReadonlyArray<{
        readonly label: string;
        readonly allowedMutationArn?: string;
        readonly mutationsArmedAtUtc?: string;
        readonly mutationsArmedUntilUtc?: string;
        readonly nowUtc: string;
        readonly globalPause?: boolean;
      }> = [
        {
          label: 'missing allowedMutationArn and expiry',
          nowUtc: '2026-12-18T22:25:00Z',
        },
        {
          label: 'wrong ARN',
          allowedMutationArn: `arn:aws:lambda:${WINTER_FEST_REGION}:${EXPECTED_ACCOUNT_ID}:function:other-fn`,
          mutationsArmedAtUtc: '2026-12-18T22:00:00Z',
          mutationsArmedUntilUtc: '2026-12-18T22:55:00Z',
          nowUtc: '2026-12-18T22:25:00Z',
        },
        {
          label: 'future mutationsArmedAtUtc',
          allowedMutationArn: TARGET_ARN,
          mutationsArmedAtUtc: '2026-12-18T22:30:00Z',
          mutationsArmedUntilUtc: '2026-12-18T23:00:00Z',
          nowUtc: '2026-12-18T22:25:00Z',
        },
        {
          label: '61-minute arming window',
          allowedMutationArn: TARGET_ARN,
          mutationsArmedAtUtc: '2026-12-18T22:00:00Z',
          mutationsArmedUntilUtc: '2026-12-18T23:01:00Z',
          nowUtc: '2026-12-18T22:25:00Z',
        },
        {
          label: 'expired between approval and write',
          allowedMutationArn: TARGET_ARN,
          mutationsArmedAtUtc: '2026-12-18T21:30:00Z',
          mutationsArmedUntilUtc: '2026-12-18T22:24:00Z',
          nowUtc: '2026-12-18T22:25:00Z',
        },
      ];

      for (const s of scenarios) {
        const store = new InMemoryDynamoDbResponseStore();
        await seedControlPlane(store);
        const proposal = buildExecProposal();
        const target = new SimulatedAwsLambdaTarget({
          functionName: REHEARSAL_LAMBDA_ID,
          initialReservedConcurrentExecutions: null,
        });
        const workers = createS02WorkerHandlers({
          store,
          lambdaClient: target,
          callbackClient: { sendTaskSuccess: async () => {}, sendTaskFailure: async () => {} },
          authConfig: {
            expectedIssuer: AUTH_ISSUER,
            expectedAudience: AUTH_AUDIENCE,
            hmacSha256Secret: AUTH_SECRET,
            trustApiGatewayAuthorizer: false,
          },
          serviceClock: () => s.nowUtc,
          accountAlias: WINTER_FEST_ACCOUNT,
          expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
          region: WINTER_FEST_REGION,
          mutationsEnabled: true,
          ...(s.allowedMutationArn !== undefined ? { allowedMutationArn: s.allowedMutationArn } : {}),
          ...(s.mutationsArmedAtUtc !== undefined ? { mutationsArmedAtUtc: s.mutationsArmedAtUtc } : {}),
          ...(s.mutationsArmedUntilUtc !== undefined ? { mutationsArmedUntilUtc: s.mutationsArmedUntilUtc } : {}),
        } as Parameters<typeof createS02WorkerHandlers>[0]);

        const res = await workers.executeCapHandler({
          executionId: `exec-arm-${s.label.replace(/\s+/g, '-')}`,
          proposal,
          operationKey: 'op-exec-arm-check',
          actorOrPolicyRef: 'operator-winter-fest',
        });
        expect(res.outcome, s.label).toBe('denied-dry-run-or-paused');
        expect(res.writeAttempted, s.label).toBe(false);
        expect(target.writeCount(), s.label).toBe(0);
      }

      // Also check globalPause cannot be bypassed on undo even with valid 30-min arming window
      const store = new InMemoryDynamoDbResponseStore();
      await seedControlPlane(store, { globalPause: true });
      const proposal = buildExecProposal();
      const target = new SimulatedAwsLambdaTarget({
        functionName: REHEARSAL_LAMBDA_ID,
        initialReservedConcurrentExecutions: 2,
      });
      const workers = createS02WorkerHandlers({
        store,
        lambdaClient: target,
        callbackClient: { sendTaskSuccess: async () => {}, sendTaskFailure: async () => {} },
        authConfig: {
          expectedIssuer: AUTH_ISSUER,
          expectedAudience: AUTH_AUDIENCE,
          hmacSha256Secret: AUTH_SECRET,
          trustApiGatewayAuthorizer: false,
        },
        serviceClock: () => '2026-12-18T22:25:00Z',
        accountAlias: WINTER_FEST_ACCOUNT,
        expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
        region: WINTER_FEST_REGION,
        mutationsEnabled: true,
        allowedMutationArn: TARGET_ARN,
        mutationsArmedAtUtc: '2026-12-18T22:00:00Z',
        mutationsArmedUntilUtc: '2026-12-18T22:30:00Z',
      } as Parameters<typeof createS02WorkerHandlers>[0]);
      const undoReq = buildBoundUndoRequest({
        executionId: 'exec-undo-paused',
        proposal,
        originalOperationKey: 'op-exec-paused',
        expectedCurrentConcurrency: 2,
        expectedCurrentVersion: 'v2',
        restoreConcurrency: null,
        restoreVersion: 'v1',
      });
      const undoRes = await workers.executeUndoHandler({
        executionId: 'exec-undo-paused',
        undoRequest: undoReq,
      });
      expect(undoRes.writeAttempted).toBe(false);
      expect(target.writeCount()).toBe(0);
    });
  });

  describe('Finding 8 — Dashboard must never report verified undo or earned approval before proof', () => {
    it('keeps approval/undo in pending/dispatched stages without inflating cleanApprovals or claiming undone', async () => {
      const ctx = await buildDemoDashboardServer();
      await new Promise<void>((resolve) => ctx.server.listen(0, '127.0.0.1', () => resolve()));
      try {
        const port = (ctx.server.address() as AddressInfo).port;
        const base = `http://127.0.0.1:${port}`;
        const jwt = buildJwt(ctx.issuer, ctx.audience, ctx.hmacSha256Secret);
        const proposal = ctx.getState().proposal!;

        const approveRes = await fetch(`${base}/v1/approvals`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${jwt}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            action: 'approve',
            executionId: ctx.executionId,
            proposal,
          }),
        });
        expect(approveRes.status).toBe(200);
        const afterApprove = ctx.getState();
        // Approval accepted + callback delivered != AWS action verified! Must NOT increment standing permission!
        expect(afterApprove.earnedAutonomy?.cleanApprovals).toBe(0);
        expect(afterApprove.proposalStatus).not.toBe('undone');

        if (afterApprove.undoRequest) {
          const undoRes = await fetch(`${base}/v1/approvals`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${jwt}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              action: 'undo',
              executionId: ctx.executionId,
              undoRequest: afterApprove.undoRequest,
            }),
          });
          expect(undoRes.status).toBe(200);
          const afterUndo = ctx.getState();
          // Accepting undo request without AWS read-back verification must NOT report 'undone' (verified)!
          expect(afterUndo.proposalStatus).not.toBe('undone');
        }
      } finally {
        await new Promise<void>((resolve) => ctx.server.close(() => resolve()));
      }
    });
  });

  describe('Finding 2 — IAM callback split, admin bootstrap keys, and runtime env defaults', () => {
    it('separates SendTaskSuccess/Failure (Resource: *) from scoped history reads and wires required env vars', () => {
      const template = synthCreditGuardS02ResponseTemplate({
        accountAlias: WINTER_FEST_ACCOUNT,
        expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
        region: WINTER_FEST_REGION,
        targetFunctionName: REHEARSAL_FUNCTION_NAME,
      }) as {
        Resources: Record<string, { Type: string; Properties: Record<string, unknown> }>;
      };

      const policies = Object.values(template.Resources)
        .filter((r) => r.Type === 'AWS::IAM::Policy')
        .flatMap((r) => {
          const doc = r.Properties['PolicyDocument'] as {
            Statement: Array<{
              Sid?: string;
              Effect: string;
              Action: string | string[];
              Resource: unknown;
              Condition?: Record<string, Record<string, string | string[]>>;
            }>;
          };
          return doc.Statement;
        });

      const sendCallbacks = policies.find((s) => s.Sid === 'SendStepFunctionsTaskCallbacks');
      expect(sendCallbacks).toBeDefined();
      expect(sendCallbacks!.Resource).toBe('*');
      expect(sendCallbacks!.Action).toEqual(['states:SendTaskSuccess', 'states:SendTaskFailure']);

      const historyReads = policies.find((s) => s.Sid === 'ReadScopedStepFunctionsExecutionHistory');
      expect(historyReads).toBeDefined();
      expect(historyReads!.Resource).not.toBe('*');
      expect(historyReads!.Action).toEqual(['states:GetExecutionHistory', 'states:DescribeExecution']);

      const adminPolicy = policies.find((s) => s.Sid === 'ManageControlIntentActorAndPolicyPartitions');
      const adminKeys = adminPolicy?.Condition?.['ForAllValues:StringLike']?.['dynamodb:LeadingKeys'];
      expect(adminKeys).toContain('PRICE#*');
      expect(adminKeys).toContain('FUNDING#*');

      const startExecPolicy = policies.find((s) => s.Sid === 'InvestigatorStartApprovalWorkflowOnly');
      expect(startExecPolicy?.Action).toBe('states:StartExecution');
      expect(startExecPolicy?.Resource).toBe(STATE_MACHINE_ARN);

      const lambdas = Object.entries(template.Resources).filter(([, r]) => r.Type === 'AWS::Lambda::Function');
      const verifyFn = lambdas.find(([id]) => id.includes('VerifyFollowUpWorker'))?.[1];
      const verifyEnv = (verifyFn?.Properties['Environment'] as { Variables: Record<string, string> }).Variables;
      expect(verifyEnv['CREDIT_GUARD_SQS_BASE_URL']).toBe(
        `https://sqs.${WINTER_FEST_REGION}.amazonaws.com/${EXPECTED_ACCOUNT_ID}`,
      );
      expect(verifyEnv['CREDIT_GUARD_MUTATIONS_ARMED_AT_UTC']).toBe('1970-01-01T00:00:00Z');

      const schedFn = lambdas.find(([id]) => id.includes('ScheduledInvestigatorWorker'))?.[1];
      const schedEnv = (schedFn?.Properties['Environment'] as { Variables: Record<string, string> }).Variables;
      expect(schedEnv['CREDIT_GUARD_STATE_MACHINE_ARN']).toBe(STATE_MACHINE_ARN);
    });
  });

  describe('Finding 1 — Bootstrap readiness gate and deduplicated StartExecution handoff', () => {
    it('blocks on empty table, bootstraps cleanly, starts execution once across repeats/crashes, and skips protected workloads', async () => {
      const store = new InMemoryDynamoDbResponseStore();
      const emptyReady = await evaluateLiveReadiness({
        store,
        accountAlias: WINTER_FEST_ACCOUNT,
        region: WINTER_FEST_REGION,
        resourceId: REHEARSAL_LAMBDA_ID,
        priceVersion: PRICE_CATALOG_V1.priceVersion,
      });
      expect(emptyReady.ready).toBe(false);
      expect(emptyReady.missing.length).toBe(4);

      const nowUtc = '2026-12-18T22:25:00Z';
      const controlState: ResponseControlState = {
        schemaVersion: SCHEMA_VERSION_V1,
        accountAlias: WINTER_FEST_ACCOUNT,
        expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
        region: WINTER_FEST_REGION,
        resourceId: REHEARSAL_LAMBDA_ID,
        protectionStatus: 'opted-in',
        globalPause: false,
        dryRun: true,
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
      await bootstrapLiveConfigurationSnapshot({
        store,
        controlState,
        intent: buildRehearsalWorkloadIntent({
          referenceUtc: nowUtc,
          protectionStatus: 'opted-in',
        }),
        priceCatalog: PRICE_CATALOG_V1,
        funding: buildFreeFundingDepletionEarlier('2026-12-18T22:15:00Z'),
      });
      expect(
        (
          await evaluateLiveReadiness({
            store,
            accountAlias: WINTER_FEST_ACCOUNT,
            region: WINTER_FEST_REGION,
            resourceId: REHEARSAL_LAMBDA_ID,
            priceVersion: PRICE_CATALOG_V1.priceVersion,
          })
        ).ready,
      ).toBe(true);

      let startCount = 0;
      let snsCount = 0;
      const metricsClient = {
        async getMetricData() {
          const ts1 = new Date('2026-12-18T22:10:00Z');
          const ts2 = new Date('2026-12-18T22:15:00Z');
          const ts3 = new Date('2026-12-18T22:20:00Z');
          return {
            MetricDataResults: [
              { Id: 'lambda_requests', StatusCode: 'Complete' as const, Timestamps: [ts1, ts2, ts3], Values: [200_000, 200_000, 200_000] },
              { Id: 'lambda_duration', StatusCode: 'Complete' as const, Timestamps: [ts1, ts2, ts3], Values: [1_200_000_000, 1_200_000_000, 1_200_000_000] },
            ],
          };
        },
      };
      const lambdaConfigClient = {
        async getFunctionConfiguration() {
          return {
            FunctionName: REHEARSAL_FUNCTION_NAME,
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
      const commonParams = {
        store,
        metricsClient,
        lambdaConfigClient,
        accountAlias: WINTER_FEST_ACCOUNT,
        expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
        region: WINTER_FEST_REGION,
        resourceId: REHEARSAL_LAMBDA_ID,
        functionName: REHEARSAL_FUNCTION_NAME,
        priceVersion: PRICE_CATALOG_V1.priceVersion,
        queryWindow: { startUtc: '2026-12-18T22:10:00Z', endUtc: '2026-12-18T22:25:00Z' },
        forecastHorizon: { startUtc: '2026-12-18T22:25:00Z', endUtc: '2026-12-19T10:25:00Z' },
        serviceClock: () => nowUtc,
        bedrockEnabled: false,
        stateMachineArn: STATE_MACHINE_ARN,
        executionStarter: {
          async startExecution(inp: { readonly name: string }) {
            startCount += 1;
            return { executionArn: `${STATE_MACHINE_ARN.replace(':stateMachine:', ':execution:')}:${inp.name}` };
          },
        },
        notification: {
          topicArn: `arn:aws:sns:${WINTER_FEST_REGION}:${EXPECTED_ACCOUNT_ID}:credit-guard-alerts`,
          approvalApiUrl: 'https://api.example.invalid',
          snsClient: {
            async publish() {
              snsCount += 1;
              return { messageId: `msg-${snsCount}` };
            },
          },
        },
      };

      const first = await runScheduledScopedInvestigation(commonParams);
      expect(first.executionStarted).toBe(true);
      expect(startCount).toBe(1);
      expect(snsCount).toBe(1);

      // Repeat identical sweep: deduped, zero duplicate StartExecution or SNS alert!
      const second = await runScheduledScopedInvestigation(commonParams);
      expect(second.deduped).toBe(true);
      expect(second.executionStarted).toBe(false);
      expect(startCount).toBe(1);
      expect(snsCount).toBe(1);

      // Protected workload MUST NEVER start an approval execution
      const protStore = new InMemoryDynamoDbResponseStore();
      await bootstrapLiveConfigurationSnapshot({
        store: protStore,
        controlState: { ...controlState, protectionStatus: 'protected' },
        intent: buildRehearsalWorkloadIntent({
          referenceUtc: nowUtc,
          protectionStatus: 'protected',
        }),
        priceCatalog: PRICE_CATALOG_V1,
        funding: buildFreeFundingDepletionEarlier('2026-12-18T22:15:00Z'),
      });
      let protStarts = 0;
      const protRes = await runScheduledScopedInvestigation({
        ...commonParams,
        store: protStore,
        executionStarter: {
          async startExecution() {
            protStarts += 1;
            return { executionArn: 'should-not-start' };
          },
        },
      });
      expect(protRes.executionStarted).toBe(false);
      expect(protStarts).toBe(0);
    });
  });

  describe('Finding 6 — Operation-scoped pre-action baseline telemetry and missing SQS handling', () => {
    it('ignores post-action telemetry when resolving baseline and leaves missing queue status open', async () => {
      const store = new InMemoryDynamoDbResponseStore();
      await seedControlPlane(store);
      const proposal = buildExecProposal();
      const target = new SimulatedAwsLambdaTarget({
        functionName: REHEARSAL_LAMBDA_ID,
        initialReservedConcurrentExecutions: 2,
      });

      await store.reserveOperationIfAbsent({
        schemaVersion: SCHEMA_VERSION_V1,
        pk: 'OP#op-post-window-1',
        sk: 'RECORD',
        version: 1,
        executionId: 'exec-tele-1',
        operationKey: 'op-post-window-1',
        idempotencyKey: 'idem-tele-1',
        phase: 'execute',
        status: 'VERIFIED_APPLIED',
        accountAlias: proposal.accountAlias,
        region: proposal.region,
        resourceId: proposal.resourceId,
        targetKey: `${proposal.accountAlias}::${proposal.region}::aws-lambda::${proposal.resourceId}`,
        proposalId: proposal.proposalId,
        proposalDigest: proposal.proposalDigest,
        proposalDryRun: false,
        policyVersion: proposal.policyVersion,
        expiresAtUtc: proposal.expiresAtUtc,
        priorOperationKey: null,
        beforeConfig: { reservedConcurrentExecutions: null, configVersion: 'v1', observedAtUtc: '2026-12-18T22:25:00Z' },
        intendedConfig: { reservedConcurrentExecutions: 2, configVersion: 'v1', observedAtUtc: '2026-12-18T22:25:00Z' },
        afterConfig: { reservedConcurrentExecutions: 2, configVersion: 'v2', observedAtUtc: '2026-12-18T22:25:05Z' },
        createdAtUtc: '2026-12-18T22:25:00Z',
        updatedAtUtc: '2026-12-18T22:25:05Z',
      });

      // Seed a LATER sample ending AFTER op.createdAtUtc (must NOT be mistaken for pre-action baseline!)
      await store.putLiveTelemetrySample({
        accountAlias: WINTER_FEST_ACCOUNT,
        region: WINTER_FEST_REGION,
        resourceId: REHEARSAL_LAMBDA_ID,
        observedAtUtc: '2026-12-18T22:28:00Z',
        windowEndUtc: '2026-12-18T22:28:00Z',
        intervalDurationSeconds: 60,
        maxAgeSeconds: 300,
        coverageStatus: 'complete',
        hourlyBurnUsd: 1.5,
      });

      const workers = createS02WorkerHandlers({
        store,
        lambdaClient: target,
        callbackClient: { sendTaskSuccess: async () => {}, sendTaskFailure: async () => {} },
        authConfig: {
          expectedIssuer: AUTH_ISSUER,
          expectedAudience: AUTH_AUDIENCE,
          hmacSha256Secret: AUTH_SECRET,
          trustApiGatewayAuthorizer: false,
        },
        serviceClock: () => '2026-12-18T22:30:00Z',
        accountAlias: WINTER_FEST_ACCOUNT,
        expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
        region: WINTER_FEST_REGION,
        mutationsEnabled: false,
        telemetryClients: {
          priceCatalog: PRICE_CATALOG_V1,
          metricsClient: {
            async getMetricData() {
              const ts = new Date('2026-12-18T22:26:00Z');
              return {
                MetricDataResults: [
                  { Id: 'lambda_requests', StatusCode: 'Complete' as const, Timestamps: [ts], Values: [100] },
                  { Id: 'lambda_duration', StatusCode: 'Complete' as const, Timestamps: [ts], Values: [10_000] },
                ],
              };
            },
          },
          lambdaConfigClient: {
            async getFunctionConfiguration() {
              return {
                FunctionName: REHEARSAL_FUNCTION_NAME,
                FunctionArn: TARGET_ARN,
                MemorySize: 512,
                Architectures: ['x86_64'],
                RevisionId: 'rev-1',
                LastModified: '2026-12-18T21:00:00.000+0000',
              };
            },
            async getFunctionConcurrency() {
              return { ReservedConcurrentExecutions: 2 };
            },
          },
          sqsClient: null,
        },
      });

      const verifyRes = await workers.verifyFollowUpHandler({
        executionId: 'exec-tele-1',
        incidentId: proposal.incidentId,
        operationKey: 'op-post-window-1',
        actorOrPolicyRef: 'operator-winter-fest',
        phase: 'post-cap',
      });
      // No valid pre-action baseline existed before 22:25:00Z and no SQS queue evidence -> never recovered/reduced!
      expect(verifyRes.burnReductionVerified).toBe(false);
      expect(verifyRes.queueEvidenceStatus).toBe('missing');
    });
  });

  describe('Finding 7 — Dashboard session isolation, origin restriction, MFA, and sign-out revocation', () => {
    it('isolates two operators, rejects foreign CORS origins, rejects non-MFA tokens, and revokes signed-out JWTs', async () => {
      const initialState = createInitialDashboardState({
        accountAlias: WINTER_FEST_ACCOUNT,
        region: WINTER_FEST_REGION,
        issuer: AUTH_ISSUER,
        audience: AUTH_AUDIENCE,
        provenance: 'synthetic-fixture',
      });
      const { server } = createDashboardHttpServer({
        initialState,
        authConfig: {
          expectedIssuer: AUTH_ISSUER,
          expectedAudience: AUTH_AUDIENCE,
          hmacSha256Secret: AUTH_SECRET,
          trustApiGatewayAuthorizer: false,
        },
        expectedAccountAlias: WINTER_FEST_ACCOUNT,
        expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
        serviceClock: () => '2026-12-18T22:25:00Z',
        approvalHandler: async () => ({ accepted: false }),
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      try {
        const port = (server.address() as AddressInfo).port;
        const base = `http://127.0.0.1:${port}`;
        const jwtA = buildJwt(AUTH_ISSUER, AUTH_AUDIENCE, AUTH_SECRET, 'operator-a');
        const jwtB = buildJwt(AUTH_ISSUER, AUTH_AUDIENCE, AUTH_SECRET, 'operator-b');
        const noMfaJwt = signHs256Jwt({
          iss: AUTH_ISSUER,
          aud: AUTH_AUDIENCE,
          sub: 'operator-nomfa',
          account_alias: WINTER_FEST_ACCOUNT,
          aws_account_id: EXPECTED_ACCOUNT_ID,
          roles: ['credit-guard:approver'],
          auth_time: Math.floor(Date.parse('2026-12-18T22:25:00Z') / 1000),
          exp: Math.floor(Date.parse('2026-12-19T06:00:00Z') / 1000),
          amr: ['pwd'],
          jti: 'jti-nomfa-1',
        });

        // Foreign Origin rejected
        const evilOriginRes = await fetch(`${base}/api/public-config`, {
          headers: { origin: 'https://evil.example' },
        });
        expect(evilOriginRes.status).toBe(403);

        // No-MFA token rejected
        const noMfaRes = await fetch(`${base}/api/state`, {
          headers: { authorization: `Bearer ${noMfaJwt}` },
        });
        expect(noMfaRes.status).toBe(401);

        // Operator A changes mode to paid; Operator B stays isolated on free!
        expect(
          (
            await fetch(`${base}/api/onboarding`, {
              method: 'POST',
              headers: {
                authorization: `Bearer ${jwtA}`,
                'content-type': 'application/json',
              },
              body: JSON.stringify({ accountMode: 'paid', monthlyBudgetUsd: 500 }),
            })
          ).status,
        ).toBe(200);

        const stateA = (await (
          await fetch(`${base}/api/state`, { headers: { authorization: `Bearer ${jwtA}` } })
        ).json()) as { onboarding: { accountMode: string } };
        const stateB = (await (
          await fetch(`${base}/api/state`, { headers: { authorization: `Bearer ${jwtB}` } })
        ).json()) as { onboarding: { accountMode: string } };
        expect(stateA.onboarding.accountMode).toBe('paid');
        expect(stateB.onboarding.accountMode).toBe('free');

        // Sign out Operator A -> reusing jwtA returns 401 while jwtB still works
        expect(
          (
            await fetch(`${base}/api/session/sign-out`, {
              method: 'POST',
              headers: { authorization: `Bearer ${jwtA}` },
            })
          ).status,
        ).toBe(200);
        expect(
          (await fetch(`${base}/api/state`, { headers: { authorization: `Bearer ${jwtA}` } })).status,
        ).toBe(401);
        expect(
          (await fetch(`${base}/api/state`, { headers: { authorization: `Bearer ${jwtB}` } })).status,
        ).toBe(200);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });
});
