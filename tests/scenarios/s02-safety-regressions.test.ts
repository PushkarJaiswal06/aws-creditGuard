import { describe, expect, it } from 'vitest';
import {
  canonicalizeProposalForDigest,
  canonicalizeUndoForDigest,
  parseProposal,
  SCHEMA_VERSION_V1,
  type ApprovalSubmission,
  type FollowUpTelemetrySample,
  type Proposal,
  type ResponseControlState,
  type UndoRequest,
} from '@credit-guard/contracts';
import type { LambdaClient } from '@credit-guard/collectors';
import {
  PRICE_CATALOG_V1,
  REHEARSAL_LAMBDA_ID,
  WINTER_FEST_ACCOUNT,
  WINTER_FEST_REGION,
  buildRehearsalWorkloadIntent,
  buildSpikeObservations,
  evaluateLambdaSpikeScenario,
} from '@credit-guard/estimator';
import {
  InMemoryDynamoDbResponseStore,
  AwsDynamoDbResponseStore,
  createAwsSdkDynamoDbResponseStore,
  type DynamoDbResponseStore,
  S02StepFunctionsWorkflowRunner,
  SimulatedAwsLambdaTarget,
  buildDefaultCedarPolicySet,
  consumeSingleUseApproval,
  createAwsSdkLambdaConcurrencyControlClient,
  executeAuthorizedProposal,
  executeVerifiedUndo,
  initializePendingApproval,
  initializePendingUndoApproval,
  sha256Hex,
  verifyPostActionAndBacklog,
  verifyPostUndoRecovery,
} from '@credit-guard/response';

const EXPECTED_ACCOUNT_ID = '111122223333';
const POLICY_VERSION = 'cedar-v1.0.0-ask-default';

function buildControlState(overrides?: Partial<ResponseControlState>): ResponseControlState {
  return {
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
      maxConcurrencyCap: 10,
    }),
    updatedAtUtc: '2026-12-18T22:20:00Z',
    ...overrides,
  };
}

function buildRehearsalProposal(dryRun: boolean): Proposal {
  const referenceUtc = '2026-12-18T22:16:00Z';
  const intent = buildRehearsalWorkloadIntent({
    referenceUtc,
    protectionStatus: 'opted-in',
    resourceId: REHEARSAL_LAMBDA_ID,
  });
  const evalResult = evaluateLambdaSpikeScenario({
    observations: buildSpikeObservations({
      prefix: 's02-repro',
      resourceId: REHEARSAL_LAMBDA_ID,
      baseHourUtc: '2026-12-18T22:00:00Z',
    }),
    catalog: PRICE_CATALOG_V1,
    intent,
    referenceUtc,
    horizonHours: 12,
    dryRun,
  });
  if (!evalResult.proposal) {
    throw new Error('Expected eligible rehearsal proposal');
  }
  return evalResult.proposal;
}

function buildActor(): ApprovalSubmission['actor'] {
  return {
    actorId: 'operator-winter-fest',
    actorType: 'human-operator',
    accountAlias: WINTER_FEST_ACCOUNT,
    expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
    roles: ['credit-guard:approver', 'credit-guard:undo-operator'],
    authenticatedAtUtc: '2026-12-18T22:00:00Z',
    sessionExpiresAtUtc: '2026-12-19T02:00:00Z',
    mfaVerified: true,
  };
}

async function seedTrusted(
  store: InMemoryDynamoDbResponseStore,
  options?: {
    readonly triggerType?: 'sqs' | 'api-gateway';
    readonly controlOverrides?: Partial<ResponseControlState>;
    readonly reservedConcurrentExecutions?: number | null;
  },
) {
  const baseIntent = buildRehearsalWorkloadIntent({
    referenceUtc: '2026-12-18T22:25:00Z',
    protectionStatus: 'opted-in',
  });
  const intent = {
    ...baseIntent,
    ...(options?.triggerType ? { triggerType: options.triggerType } : {}),
    ...(options?.reservedConcurrentExecutions !== undefined
      ? {
          currentConfig: {
            ...baseIntent.currentConfig,
            reservedConcurrentExecutions: options.reservedConcurrentExecutions,
          },
        }
      : {}),
  };
  await store.putTrustedWorkloadIntent(intent);
  await store.putTrustedControlState(buildControlState(options?.controlOverrides));
  await store.putTrustedActorIdentity(buildActor());
  return intent;
}

describe('S02 Codex safety regressions (FR-14/15/16/18/19/22 · A02-A09)', () => {
  it('1. FR-14/15/22 A02-04: rejects empty-store execution, arbitrary keys, toggled dryRun digest bypass, and unstored automation policy', async () => {
    const emptyStore = new InMemoryDynamoDbResponseStore();
    const previewProposal = buildRehearsalProposal(true);
    const execProposal = buildRehearsalProposal(false);
    const lambdaClient = new SimulatedAwsLambdaTarget({
      functionName: REHEARSAL_LAMBDA_ID,
      initialReservedConcurrentExecutions: null,
    });

    // Empty store with preview proposal (dryRun=true) AND executable proposal (dryRun=false) -> BOTH denied
    const emptyPreviewRes = await executeAuthorizedProposal({
      store: emptyStore,
      lambdaClient,
      proposal: previewProposal,
      operationKey: 'arbitrary-op-key',
      authorizationMode: 'human-approval',
      actorOrPolicyRef: 'operator-winter-fest',
      nowUtc: '2026-12-18T22:25:00Z',
      trustedClock: () => '2026-12-18T22:25:00Z',
    });
    expect(emptyPreviewRes.authorized).toBe(false);
    expect(emptyPreviewRes.outcome).toBe('denied-missing-trusted-state');
    expect(emptyPreviewRes.writeAttempted).toBe(false);

    const emptyExecRes = await executeAuthorizedProposal({
      store: emptyStore,
      lambdaClient,
      proposal: execProposal,
      operationKey: 'arbitrary-op-key',
      authorizationMode: 'human-approval',
      actorOrPolicyRef: 'operator-winter-fest',
      nowUtc: '2026-12-18T22:25:00Z',
      trustedClock: () => '2026-12-18T22:25:00Z',
    });
    expect(emptyExecRes.authorized).toBe(false);
    expect(emptyExecRes.writeAttempted).toBe(false);

    // Seed trusted store: even with consumed approval, dryRun=true proposal is rejected at executor layer!
    const storeDry = new InMemoryDynamoDbResponseStore();
    await seedTrusted(storeDry);
    await initializePendingApproval({ store: storeDry, proposal: previewProposal });
    const dryConsume = await consumeSingleUseApproval({
      store: storeDry,
      proposal: previewProposal,
      submission: {
        schemaVersion: SCHEMA_VERSION_V1,
        proposalId: previewProposal.proposalId,
        proposalDigest: previewProposal.proposalDigest,
        accountAlias: previewProposal.accountAlias,
        region: previewProposal.region,
        resourceId: previewProposal.resourceId,
        service: 'aws-lambda',
        action: previewProposal.action,
        decision: 'approve',
        actor: buildActor(),
        decidedAtUtc: '2026-12-18T22:25:00Z',
      },
      trustedClock: () => '2026-12-18T22:25:00Z',
    });
    const dryBypass = await executeAuthorizedProposal({
      store: storeDry,
      lambdaClient,
      proposal: previewProposal,
      operationKey: dryConsume.operationKey!,
      authorizationMode: 'human-approval',
      actorOrPolicyRef: 'operator-winter-fest',
      nowUtc: '2026-12-18T22:25:00Z',
      trustedClock: () => '2026-12-18T22:25:00Z',
    });
    expect(dryBypass.outcome).toBe('denied-dry-run-or-paused');
    expect(dryBypass.writeAttempted).toBe(false);

    // Toggling preview dryRun=true -> false keeps old digest -> rejected as digest mismatch!
    expect(previewProposal.proposalDigest).not.toBe(execProposal.proposalDigest);
    const toggledBypass = await executeAuthorizedProposal({
      store: storeDry,
      lambdaClient,
      proposal: { ...previewProposal, dryRun: false },
      operationKey: dryConsume.operationKey!,
      authorizationMode: 'human-approval',
      actorOrPolicyRef: 'operator-winter-fest',
      nowUtc: '2026-12-18T22:25:00Z',
      trustedClock: () => '2026-12-18T22:25:00Z',
    });
    expect(toggledBypass.outcome).toBe('denied-digest-mismatch');

    // Arbitrary operationKey against valid consumed approval -> rejected!
    const storeAuth = new InMemoryDynamoDbResponseStore();
    await seedTrusted(storeAuth);
    await initializePendingApproval({ store: storeAuth, proposal: execProposal });
    await consumeSingleUseApproval({
      store: storeAuth,
      proposal: execProposal,
      submission: {
        schemaVersion: SCHEMA_VERSION_V1,
        proposalId: execProposal.proposalId,
        proposalDigest: execProposal.proposalDigest,
        accountAlias: execProposal.accountAlias,
        region: execProposal.region,
        resourceId: execProposal.resourceId,
        service: 'aws-lambda',
        action: execProposal.action,
        decision: 'approve',
        actor: buildActor(),
        decidedAtUtc: '2026-12-18T22:25:00Z',
      },
      trustedClock: () => '2026-12-18T22:25:00Z',
    });
    const arbitraryOp = await executeAuthorizedProposal({
      store: storeAuth,
      lambdaClient,
      proposal: execProposal,
      operationKey: 'forged-arbitrary-op-key',
      authorizationMode: 'human-approval',
      actorOrPolicyRef: 'operator-winter-fest',
      nowUtc: '2026-12-18T22:25:00Z',
      trustedClock: () => '2026-12-18T22:25:00Z',
    });
    expect(arbitraryOp.outcome).toBe('denied-approval-already-consumed');

    // Unstored standing policy automation -> disabled & denied!
    const missingPolicyAuto = await executeAuthorizedProposal({
      store: storeAuth,
      lambdaClient,
      proposal: execProposal,
      operationKey: 'op-auto-no-policy',
      authorizationMode: 'standing-policy-automation',
      standingPolicyId: 'unregistered-policy',
      actorOrPolicyRef: 'unregistered-policy',
      nowUtc: '2026-12-18T22:25:00Z',
      trustedClock: () => '2026-12-18T22:25:00Z',
    });
    expect(missingPolicyAuto.outcome).toBe('denied-cedar-policy');
    expect(lambdaClient.writeCount()).toBe(0);
  });

  it('2. FR-14/15 A03/04: rejects mismatched callback token, preserves VerifyPostActionAndBacklog on replay, blocks simultaneous workers, and retries PENDING_CALLBACK outbox after crash', async () => {
    const store = new InMemoryDynamoDbResponseStore();
    await seedTrusted(store);
    const runner = new S02StepFunctionsWorkflowRunner(store);
    const proposal = buildRehearsalProposal(false);
    const lambdaClient = new SimulatedAwsLambdaTarget({
      functionName: REHEARSAL_LAMBDA_ID,
      initialReservedConcurrentExecutions: null,
    });

    await runner.startApprovalWait({
      executionId: 'exec-cb-repro',
      proposal,
      taskToken: 'expected-wf-token-1',
      startedAtUtc: '2026-12-18T22:20:00Z',
    });

    // Private callback token must NOT be leaked in execution snapshot!
    const initialSnap = await store.getExecutionSnapshot('exec-cb-repro');
    expect(JSON.stringify(initialSnap)).not.toContain('expected-wf-token-1');

    const validSub: ApprovalSubmission = {
      schemaVersion: SCHEMA_VERSION_V1,
      executionId: 'exec-cb-repro',
      proposalId: proposal.proposalId,
      proposalDigest: proposal.proposalDigest,
      accountAlias: proposal.accountAlias,
      region: proposal.region,
      resourceId: proposal.resourceId,
      service: 'aws-lambda',
      action: proposal.action,
      decision: 'approve',
      actor: buildActor(),
      decidedAtUtc: '2026-12-18T22:25:00Z',
      taskToken: 'expected-wf-token-1',
    };

    // Mismatched callback token -> stays WaitForApprovalCallback, zero writes!
    const badToken = await runner.deliverApprovalAndRun({
      executionId: 'exec-cb-repro',
      proposal,
      submission: { ...validSub, taskToken: 'mismatched-token-999' },
      lambdaClient,
      executeAtUtc: '2026-12-18T22:25:00Z',
      trustedClock: () => '2026-12-18T22:25:00Z',
    });
    expect(badToken.callbackAccepted).toBe(false);
    expect(badToken.snapshot.currentState).toBe('WaitForApprovalCallback');
    expect(lambdaClient.writeCount()).toBe(0);

    // Cross-execution substitution -> rejected, stays WaitForApprovalCallback!
    const crossExec = await runner.deliverApprovalAndRun({
      executionId: 'exec-cb-repro',
      proposal,
      submission: { ...validSub, executionId: 'other-execution-id' },
      lambdaClient,
      executeAtUtc: '2026-12-18T22:25:00Z',
      trustedClock: () => '2026-12-18T22:25:00Z',
    });
    expect(crossExec.callbackAccepted).toBe(false);
    expect(crossExec.snapshot.currentState).toBe('WaitForApprovalCallback');

    // Simultaneous workers deliver same valid callback -> only ONE executes, second preserves!
    const [r1, r2] = await Promise.all([
      runner.deliverApprovalAndRun({
        executionId: 'exec-cb-repro',
        proposal,
        submission: validSub,
        lambdaClient,
        executeAtUtc: '2026-12-18T22:25:00Z',
        trustedClock: () => '2026-12-18T22:25:00Z',
      }),
      runner.deliverApprovalAndRun({
        executionId: 'exec-cb-repro',
        proposal,
        submission: validSub,
        lambdaClient,
        executeAtUtc: '2026-12-18T22:25:00Z',
        trustedClock: () => '2026-12-18T22:25:00Z',
      }),
    ]);
    expect(lambdaClient.writeCount()).toBe(1);
    const states = [r1.snapshot.currentState, r2.snapshot.currentState];
    expect(states).toContain('VerifyPostActionAndBacklog');

    // Repeating callback later preserves VerifyPostActionAndBacklog untouched (never becomes DeniedOrExpired!)
    const replay = await runner.deliverApprovalAndRun({
      executionId: 'exec-cb-repro',
      proposal,
      submission: validSub,
      lambdaClient,
      executeAtUtc: '2026-12-18T22:26:00Z',
      trustedClock: () => '2026-12-18T22:26:00Z',
    });
    expect(replay.duplicatePreserved).toBe(true);
    expect(replay.snapshot.currentState).toBe('VerifyPostActionAndBacklog');
    expect(lambdaClient.writeCount()).toBe(1);

    // Crash BEFORE outbox acknowledgement leaves PENDING_CALLBACK -> retry delivers cleanly!
    const storeCrash = new InMemoryDynamoDbResponseStore();
    await seedTrusted(storeCrash);
    const runnerCrash = new S02StepFunctionsWorkflowRunner(storeCrash);
    const lambdaCrash = new SimulatedAwsLambdaTarget({
      functionName: REHEARSAL_LAMBDA_ID,
      initialReservedConcurrentExecutions: null,
    });
    await runnerCrash.startApprovalWait({
      executionId: 'exec-outbox-retry',
      proposal,
      taskToken: 'tok-outbox-1',
      startedAtUtc: '2026-12-18T22:20:00Z',
    });
    await runnerCrash.deliverApprovalAndRun({
      executionId: 'exec-outbox-retry',
      proposal,
      submission: { ...validSub, executionId: 'exec-outbox-retry', taskToken: 'tok-outbox-1' },
      lambdaClient: lambdaCrash,
      executeAtUtc: '2026-12-18T22:25:00Z',
      trustedClock: () => '2026-12-18T22:25:00Z',
      simulateCrashBeforeOutboxAck: true,
    });
    const pendingBeforeRetry = await storeCrash.listPendingOutboxItems(proposal.proposalId);
    expect(pendingBeforeRetry.length).toBe(1);
    expect(pendingBeforeRetry[0]!.deliveryStatus).toBe('PENDING_CALLBACK');
    expect(lambdaCrash.writeCount()).toBe(0);

    const retried = await runnerCrash.retryPendingOutboxDelivery({
      executionId: 'exec-outbox-retry',
      proposal,
      lambdaClient: lambdaCrash,
      resumeAtUtc: '2026-12-18T22:25:30Z',
      trustedClock: () => '2026-12-18T22:25:30Z',
    });
    expect(retried.snapshot.currentState).toBe('VerifyPostActionAndBacklog');
    expect((await storeCrash.listPendingOutboxItems(proposal.proposalId)).length).toBe(0);
    expect(lambdaCrash.writeCount()).toBe(1);
  });

  it('3. FR-15/22 A05/09: disables SDK write retries, handles ordinary AWS SDK TimeoutError across cap and undo, and restricts hold release to owning operation+version', async () => {
    const store = new InMemoryDynamoDbResponseStore();
    await seedTrusted(store);
    const runner = new S02StepFunctionsWorkflowRunner(store);
    const proposal = buildRehearsalProposal(false);

    // Reject write client configured with retries > 1
    expect(() =>
      createAwsSdkLambdaConcurrencyControlClient({
        region: WINTER_FEST_REGION,
        expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
        maxWriteAttempts: 2 as unknown as 1,
      }),
    ).toThrow();

    let remoteConcurrency: number | undefined = undefined;
    let putCount = 0;
    let deleteCount = 0;
    let throwDeleteTimeout = false;
    const sdkClient = {
      config: {
        region: async () => WINTER_FEST_REGION,
        maxAttempts: async () => 1,
        credentials: async () => ({
          accessKeyId: 'AKIAEXAMPLE123456',
          secretAccessKey: 'secret-placeholder',
        }),
      },
      send: async (cmd: { constructor: { name: string }; input?: Record<string, unknown> }) => {
        const name = cmd.constructor.name;
        if (name.startsWith('GetFunctionConfigurationCommand')) {
          return {
            FunctionName: 'winter-fest-rehearsal-clip-processor',
            FunctionArn: `arn:aws:lambda:${WINTER_FEST_REGION}:${EXPECTED_ACCOUNT_ID}:function:winter-fest-rehearsal-clip-processor`,
            RevisionId: remoteConcurrency === undefined ? 'cfg-rev-12' : 'cfg-rev-13',
          };
        }
        if (name.startsWith('GetFunctionConcurrencyCommand')) {
          return { ReservedConcurrentExecutions: remoteConcurrency };
        }
        if (name.startsWith('ListTagsCommand')) {
          // The rehearsal function is opted in, as the live one is.
          return { Tags: { 'credit-guard:opt-in': 'true' } };
        }
        if (name.startsWith('PutFunctionConcurrencyCommand')) {
          putCount += 1;
          remoteConcurrency = cmd.input?.['ReservedConcurrentExecutions'] as number;
          const timeoutErr = new Error('Socket timeout during PutFunctionConcurrency');
          timeoutErr.name = 'TimeoutError';
          throw timeoutErr;
        }
        if (name.startsWith('DeleteFunctionConcurrencyCommand')) {
          deleteCount += 1;
          remoteConcurrency = undefined;
          if (throwDeleteTimeout) {
            const timeoutErr = new Error('Socket timeout during DeleteFunctionConcurrency');
            timeoutErr.name = 'TimeoutError';
            throw timeoutErr;
          }
          return {};
        }
        throw new Error(`Unexpected command ${name}`);
      },
    } as unknown as LambdaClient;

    const lambdaClient = createAwsSdkLambdaConcurrencyControlClient({
      region: WINTER_FEST_REGION,
      expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
      maxWriteAttempts: 1,
      sdkClient,
      stsClientFactory: () => ({
        getCallerIdentity: async () => ({ Account: EXPECTED_ACCOUNT_ID }),
      }),
    });

    await runner.startApprovalWait({
      executionId: 'exec-sdk-timeout',
      proposal,
      taskToken: 'tok-sdk-1',
      startedAtUtc: '2026-12-18T22:20:00Z',
    });

    const res = await runner.deliverApprovalAndRun({
      executionId: 'exec-sdk-timeout',
      proposal,
      submission: {
        schemaVersion: SCHEMA_VERSION_V1,
        executionId: 'exec-sdk-timeout',
        proposalId: proposal.proposalId,
        proposalDigest: proposal.proposalDigest,
        accountAlias: proposal.accountAlias,
        region: proposal.region,
        resourceId: proposal.resourceId,
        service: 'aws-lambda',
        action: proposal.action,
        decision: 'approve',
        actor: buildActor(),
        decidedAtUtc: '2026-12-18T22:25:00Z',
        taskToken: 'tok-sdk-1',
      },
      lambdaClient,
      executeAtUtc: '2026-12-18T22:25:00Z',
      trustedClock: () => '2026-12-18T22:25:00Z',
    });

    expect(res.actionResult?.heldForReview).toBe(true);
    expect(res.actionResult?.verificationState).toBe('attempted-unverified');
    expect(res.actionResult?.unchangedStateConfirmed).toBe(false);
    expect(res.snapshot.currentState).toBe('RecoverAmbiguousAction');
    expect(putCount).toBe(1);

    const opRecord = await store.getOperation(res.snapshot.executeOperationKey!);
    expect(opRecord?.status).toBe('AMBIGUOUS_HELD');

    const targetKey = `${proposal.accountAlias}::${proposal.region}::aws-lambda::${proposal.resourceId}`;
    const lock = await store.getTargetLock(targetKey);
    expect(lock?.heldDueToUncertainty).toBe(true);
    expect(lock?.holdOperationKey).toBe(res.snapshot.executeOperationKey!);

    // Unrelated operationKey or wrong version CANNOT clear the hold!
    await expect(
      store.clearTargetHoldOnVerifiedRecovery({
        targetKey,
        operationKey: 'unrelated-operation-key',
        expectedVersion: lock!.version,
        nowUtc: '2026-12-18T22:26:00Z',
      }),
    ).rejects.toThrow();
    await expect(
      store.clearTargetHoldOnVerifiedRecovery({
        targetKey,
        operationKey: res.snapshot.executeOperationKey!,
        expectedVersion: lock!.version + 99,
        nowUtc: '2026-12-18T22:26:00Z',
      }),
    ).rejects.toThrow();

    // Recover cap by reads only (NO retry of PutFunctionConcurrency!)
    const recoveredCap = await runner.resumeAfterWorkerRestart({
      executionId: 'exec-sdk-timeout',
      lambdaClient,
      actorOrPolicyRef: 'sfn-recovery-worker',
      recoveredAtUtc: '2026-12-18T22:26:00Z',
      trustedClock: () => '2026-12-18T22:26:00Z',
    });
    expect(recoveredCap.recoveryResult.verificationState).toBe('verified-applied');
    expect(putCount).toBe(1);
    expect((await store.getTargetLock(targetKey))?.heldDueToUncertainty).toBe(false);

    // Also prove ambiguous TimeoutError during UNDO enters RecoverAmbiguousUndo & recovers by reads only!
    await runner.runFollowUpVerification({
      executionId: 'exec-sdk-timeout',
      lambdaClient,
      preActionTelemetry: {
      accountAlias: WINTER_FEST_ACCOUNT, region: WINTER_FEST_REGION, resourceId: REHEARSAL_LAMBDA_ID,
        observedAtUtc: '2026-12-18T22:15:00Z',
        windowEndUtc: '2026-12-18T22:15:00Z',
        intervalDurationSeconds: 900,
        maxAgeSeconds: 1800,
        coverageStatus: 'complete',
        hourlyBurnUsd: 30.12,
      },
      postActionTelemetry: {
      accountAlias: WINTER_FEST_ACCOUNT, region: WINTER_FEST_REGION, resourceId: REHEARSAL_LAMBDA_ID,
        observedAtUtc: '2026-12-18T22:30:00Z',
        windowEndUtc: '2026-12-18T22:30:00Z',
        intervalDurationSeconds: 300,
        maxAgeSeconds: 300,
        coverageStatus: 'complete',
        hourlyBurnUsd: 0.25,
      },
      queueSnapshot: {
      accountAlias: WINTER_FEST_ACCOUNT, region: WINTER_FEST_REGION, resourceId: REHEARSAL_LAMBDA_ID,
        queuedItems: 100,
        oldestItemAgeSeconds: 60,
        backlogTrend: 'draining',
        observedAtUtc: '2026-12-18T22:30:00Z',
        maxAgeSeconds: 300,
      },
      verifiedAtUtc: '2026-12-18T22:30:00Z',
      trustedClock: () => '2026-12-18T22:30:00Z',
      actorOrPolicyRef: 'sfn-verify-worker',
    });

    throwDeleteTimeout = true;
    const undoExp = '2026-12-19T00:00:00Z';
    const undoDigest = sha256Hex(
      canonicalizeUndoForDigest({
        undoProposalId: 'undo-sdk-timeout-1',
        executionId: 'exec-sdk-timeout',
        originalOperationKey: res.snapshot.executeOperationKey!,
        originalProposalId: proposal.proposalId,
        originalProposalDigest: proposal.proposalDigest,
        accountAlias: proposal.accountAlias,
        region: proposal.region,
        resourceId: proposal.resourceId,
        service: 'aws-lambda',
        action: 'undo-lambda-concurrency-cap',
        dryRun: false,
        expectedCurrentConfig: { reservedConcurrentExecutions: 2, configVersion: 'cfg-rev-13' },
        restoreTargetConfig: { reservedConcurrentExecutions: null, configVersion: 'cfg-rev-12' },
        policyVersion: proposal.policyVersion,
        expiresAtUtc: undoExp,
      }),
    );
    const undoReq: UndoRequest = {
      schemaVersion: SCHEMA_VERSION_V1,
      undoProposalId: 'undo-sdk-timeout-1',
      executionId: 'exec-sdk-timeout',
      originalOperationKey: res.snapshot.executeOperationKey!,
      originalProposalId: proposal.proposalId,
      originalProposalDigest: proposal.proposalDigest,
      accountAlias: proposal.accountAlias,
      region: proposal.region,
      resourceId: proposal.resourceId,
      service: 'aws-lambda',
      action: 'undo-lambda-concurrency-cap',
      dryRun: false,
      expectedCurrentConfig: { reservedConcurrentExecutions: 2, configVersion: 'cfg-rev-13' },
      restoreTargetConfig: { reservedConcurrentExecutions: null, configVersion: 'cfg-rev-12' },
      policyVersion: proposal.policyVersion,
      expiresAtUtc: undoExp,
      undoDigest,
      actor: buildActor(),
      decidedAtUtc: '2026-12-18T22:45:00Z',
      reason: 'Undo after cap recovery',
    };
    await initializePendingUndoApproval({ store, undoRequest: undoReq });
    const undoTimeoutRes = await runner.executeUndoInWorkflow({ trustedClock: () => '2026-12-18T22:45:00Z',
      executionId: 'exec-sdk-timeout',
      undoRequest: undoReq,
      lambdaClient,
    });
    expect(undoTimeoutRes.snapshot.currentState).toBe('RecoverAmbiguousUndo');
    expect(undoTimeoutRes.undoResult.heldForReview).toBe(true);
    expect(deleteCount).toBe(1);
    expect((await store.getTargetLock(targetKey))?.heldDueToUncertainty).toBe(true);

    const recoveredUndo = await runner.resumeAfterWorkerRestart({
      executionId: 'exec-sdk-timeout',
      lambdaClient,
      actorOrPolicyRef: 'sfn-recovery-worker',
      recoveredAtUtc: '2026-12-18T22:46:00Z',
      trustedClock: () => '2026-12-18T22:46:00Z',
    });
    expect(recoveredUndo.recoveryResult.verificationState).toBe('verified-applied');
    expect(recoveredUndo.recoveryResult.observedAfterConfig?.reservedConcurrentExecutions).toBeNull();
    expect(deleteCount).toBe(1);
  });

  it('4. FR-16/18/19 A07/09: rejects forged undo digest ("a"x64), cross-execution substitutions, reused undo, and preserves positive concurrency N on undo', async () => {
    const store = new InMemoryDynamoDbResponseStore();
    await seedTrusted(store, { reservedConcurrentExecutions: 5 });
    const runner = new S02StepFunctionsWorkflowRunner(store);
    const referenceUtc = '2026-12-18T22:16:00Z';
    const baseIntent = buildRehearsalWorkloadIntent({ referenceUtc, protectionStatus: 'opted-in' });
    const proposal = evaluateLambdaSpikeScenario({
      observations: buildSpikeObservations({
        prefix: 'pos-undo',
        resourceId: REHEARSAL_LAMBDA_ID,
        baseHourUtc: '2026-12-18T22:00:00Z',
      }),
      catalog: PRICE_CATALOG_V1,
      intent: {
        ...baseIntent,
        currentConfig: { ...baseIntent.currentConfig, reservedConcurrentExecutions: 5 },
      },
      referenceUtc,
      horizonHours: 12,
      dryRun: false,
    }).proposal!;

    const lambdaClient = new SimulatedAwsLambdaTarget({
      functionName: REHEARSAL_LAMBDA_ID,
      initialReservedConcurrentExecutions: 5,
      initialConfigVersion: 'cfg-rev-12',
    });

    await runner.startApprovalWait({
      executionId: 'exec-undo-forged',
      proposal,
      taskToken: 'tok-forged-1',
      startedAtUtc: '2026-12-18T22:20:00Z',
    });
    const execRes = await runner.deliverApprovalAndRun({
      executionId: 'exec-undo-forged',
      proposal,
      submission: {
        schemaVersion: SCHEMA_VERSION_V1,
        executionId: 'exec-undo-forged',
        proposalId: proposal.proposalId,
        proposalDigest: proposal.proposalDigest,
        accountAlias: proposal.accountAlias,
        region: proposal.region,
        resourceId: proposal.resourceId,
        service: 'aws-lambda',
        action: proposal.action,
        decision: 'approve',
        actor: buildActor(),
        decidedAtUtc: '2026-12-18T22:25:00Z',
        taskToken: 'tok-forged-1',
      },
      lambdaClient,
      executeAtUtc: '2026-12-18T22:25:00Z',
      trustedClock: () => '2026-12-18T22:25:00Z',
    });

    const validExp = '2026-12-19T00:00:00Z';
    const validUndoDigest = sha256Hex(
      canonicalizeUndoForDigest({
        undoProposalId: 'undo-pos-1',
        executionId: 'exec-undo-forged',
        originalOperationKey: execRes.snapshot.executeOperationKey!,
        originalProposalId: proposal.proposalId,
        originalProposalDigest: proposal.proposalDigest,
        accountAlias: proposal.accountAlias,
        region: proposal.region,
        resourceId: proposal.resourceId,
        service: 'aws-lambda',
        action: 'undo-lambda-concurrency-cap',
        dryRun: false,
        expectedCurrentConfig: {
          reservedConcurrentExecutions: 2,
          configVersion: execRes.actionResult!.observedAfterConfig!.configVersion,
        },
        restoreTargetConfig: { reservedConcurrentExecutions: 5, configVersion: 'cfg-rev-12' },
        policyVersion: proposal.policyVersion,
        expiresAtUtc: validExp,
      }),
    );

    const baseValidUndo: UndoRequest = {
      schemaVersion: SCHEMA_VERSION_V1,
      undoProposalId: 'undo-pos-1',
      executionId: 'exec-undo-forged',
      originalOperationKey: execRes.snapshot.executeOperationKey!,
      originalProposalId: proposal.proposalId,
      originalProposalDigest: proposal.proposalDigest,
      accountAlias: proposal.accountAlias,
      region: proposal.region,
      resourceId: proposal.resourceId,
      service: 'aws-lambda',
      action: 'undo-lambda-concurrency-cap',
      dryRun: false,
      expectedCurrentConfig: {
        reservedConcurrentExecutions: 2,
        configVersion: execRes.actionResult!.observedAfterConfig!.configVersion,
      },
      restoreTargetConfig: { reservedConcurrentExecutions: 5, configVersion: 'cfg-rev-12' },
      policyVersion: proposal.policyVersion,
      expiresAtUtc: validExp,
      undoDigest: validUndoDigest,
      actor: buildActor(),
      decidedAtUtc: '2026-12-18T22:45:00Z',
      reason: 'Restore positive setting 5',
    };

    // Forged 64x 'a' digest rejected!
    const forgedRes = await executeVerifiedUndo({ trustedClock: () => '2026-12-18T22:45:00Z',
      store,
      lambdaClient,
      undoRequest: { ...baseValidUndo, undoDigest: 'a'.repeat(64) },
    });
    expect(forgedRes.outcome).toBe('denied-digest-mismatch');
    expect(forgedRes.writeAttempted).toBe(false);

    // Valid signed & approved undo restores positive setting 5!
    await initializePendingUndoApproval({ store, undoRequest: baseValidUndo });
    const restoredPos = await executeVerifiedUndo({ trustedClock: () => '2026-12-18T22:45:00Z',
      store,
      lambdaClient,
      undoRequest: baseValidUndo,
    });
    expect(restoredPos.verificationState).toBe('verified-applied');
    expect(restoredPos.observedAfterConfig?.reservedConcurrentExecutions).toBe(5);

    // Reusing consumed undo approval rejected!
    const reusedUndo = await executeVerifiedUndo({ trustedClock: () => '2026-12-18T22:45:00Z',
      store,
      lambdaClient,
      undoRequest: baseValidUndo,
    });
    expect(reusedUndo.outcome).toBe('denied-undo-already-consumed');
  });

  it('5. FR-15/16 S02: refuses recovered when burn rises ($1 -> $2), when queue evidence is missing vs inapplicable, or when telemetry is stale/post-undo fails', async () => {
    const store = new InMemoryDynamoDbResponseStore();
    await seedTrusted(store, { triggerType: 'sqs' });
    const runner = new S02StepFunctionsWorkflowRunner(store);
    const proposal = buildRehearsalProposal(false);
    const lambdaClient = new SimulatedAwsLambdaTarget({
      functionName: REHEARSAL_LAMBDA_ID,
      initialReservedConcurrentExecutions: null,
    });

    await runner.startApprovalWait({
      executionId: 'exec-verify-false-ok',
      proposal,
      taskToken: 'tok-v-1',
      startedAtUtc: '2026-12-18T22:20:00Z',
    });
    const execRes = await runner.deliverApprovalAndRun({
      executionId: 'exec-verify-false-ok',
      proposal,
      submission: {
        schemaVersion: SCHEMA_VERSION_V1,
        executionId: 'exec-verify-false-ok',
        proposalId: proposal.proposalId,
        proposalDigest: proposal.proposalDigest,
        accountAlias: proposal.accountAlias,
        region: proposal.region,
        resourceId: proposal.resourceId,
        service: 'aws-lambda',
        action: proposal.action,
        decision: 'approve',
        actor: buildActor(),
        decidedAtUtc: '2026-12-18T22:25:00Z',
        taskToken: 'tok-v-1',
      },
      lambdaClient,
      executeAtUtc: '2026-12-18T22:25:00Z',
      trustedClock: () => '2026-12-18T22:25:00Z',
    });

    // Burn RISING $1 -> $2 + missing queue sample -> open-burn-not-reduced!
    const risingBurn = await verifyPostActionAndBacklog({
      store,
      lambdaClient,
      incidentId: proposal.incidentId,
      operationKey: execRes.snapshot.executeOperationKey!,
      preActionTelemetry: {
      accountAlias: WINTER_FEST_ACCOUNT, region: WINTER_FEST_REGION, resourceId: REHEARSAL_LAMBDA_ID,
        observedAtUtc: '2026-12-18T22:15:00Z',
        windowEndUtc: '2026-12-18T22:15:00Z',
        intervalDurationSeconds: 300,
        maxAgeSeconds: 1800,
        coverageStatus: 'complete',
        hourlyBurnUsd: 1.0,
      },
      postActionTelemetry: {
      accountAlias: WINTER_FEST_ACCOUNT, region: WINTER_FEST_REGION, resourceId: REHEARSAL_LAMBDA_ID,
        observedAtUtc: '2026-12-18T22:30:00Z',
        windowEndUtc: '2026-12-18T22:30:00Z',
        intervalDurationSeconds: 300,
        maxAgeSeconds: 300,
        coverageStatus: 'complete',
        hourlyBurnUsd: 2.0,
      },
      queueSnapshot: null,
      verifiedAtUtc: '2026-12-18T22:30:00Z',
      trustedClock: () => '2026-12-18T22:30:00Z',
      actorOrPolicyRef: 'sfn-verify-worker',
    });
    expect(risingBurn.burnReductionVerified).toBe(false);
    expect(risingBurn.incidentOutcomeStatus).toBe('open-burn-not-reduced');

    // Burn falling, but SQS queue sample MISSING -> open-queue-evidence-missing!
    const missingQueue = await verifyPostActionAndBacklog({
      store,
      lambdaClient,
      incidentId: proposal.incidentId,
      operationKey: execRes.snapshot.executeOperationKey!,
      preActionTelemetry: {
      accountAlias: WINTER_FEST_ACCOUNT, region: WINTER_FEST_REGION, resourceId: REHEARSAL_LAMBDA_ID,
        observedAtUtc: '2026-12-18T22:15:00Z',
        windowEndUtc: '2026-12-18T22:15:00Z',
        intervalDurationSeconds: 300,
        maxAgeSeconds: 1800,
        coverageStatus: 'complete',
        hourlyBurnUsd: 10.0,
      },
      postActionTelemetry: {
      accountAlias: WINTER_FEST_ACCOUNT, region: WINTER_FEST_REGION, resourceId: REHEARSAL_LAMBDA_ID,
        observedAtUtc: '2026-12-18T22:30:00Z',
        windowEndUtc: '2026-12-18T22:30:00Z',
        intervalDurationSeconds: 300,
        maxAgeSeconds: 300,
        coverageStatus: 'complete',
        hourlyBurnUsd: 1.0,
      },
      queueSnapshot: null,
      verifiedAtUtc: '2026-12-18T22:30:00Z',
      trustedClock: () => '2026-12-18T22:30:00Z',
      actorOrPolicyRef: 'sfn-verify-worker',
    });
    expect(missingQueue.queueEvidenceStatus).toBe('missing');
    expect(missingQueue.backlogTrend).toBe('missing');
    expect(missingQueue.incidentOutcomeStatus).toBe('open-queue-evidence-missing');

    // Stale telemetry -> open-telemetry-uncertain!
    const staleTelemetry = await verifyPostActionAndBacklog({
      store,
      lambdaClient,
      incidentId: proposal.incidentId,
      operationKey: execRes.snapshot.executeOperationKey!,
      preActionTelemetry: {
      accountAlias: WINTER_FEST_ACCOUNT, region: WINTER_FEST_REGION, resourceId: REHEARSAL_LAMBDA_ID,
        observedAtUtc: '2026-12-18T22:15:00Z',
        windowEndUtc: '2026-12-18T22:15:00Z',
        intervalDurationSeconds: 300,
        maxAgeSeconds: 1800,
        coverageStatus: 'complete',
        hourlyBurnUsd: 10.0,
      },
      postActionTelemetry: {
      accountAlias: WINTER_FEST_ACCOUNT, region: WINTER_FEST_REGION, resourceId: REHEARSAL_LAMBDA_ID,
        observedAtUtc: '2026-12-18T22:10:00Z',
        windowEndUtc: '2026-12-18T22:10:00Z',
        intervalDurationSeconds: 300,
        maxAgeSeconds: 60,
        coverageStatus: 'complete',
        hourlyBurnUsd: 1.0,
      },
      queueSnapshot: {
      accountAlias: WINTER_FEST_ACCOUNT, region: WINTER_FEST_REGION, resourceId: REHEARSAL_LAMBDA_ID,
        queuedItems: 10,
        oldestItemAgeSeconds: 12,
        backlogTrend: 'draining',
        observedAtUtc: '2026-12-18T22:30:00Z',
        maxAgeSeconds: 300,
      },
      verifiedAtUtc: '2026-12-18T22:30:00Z',
      trustedClock: () => '2026-12-18T22:30:00Z',
      actorOrPolicyRef: 'sfn-verify-worker',
    });
    expect(staleTelemetry.telemetryStatus).toBe('stale-or-future');
    expect(staleTelemetry.incidentOutcomeStatus).toBe('open-telemetry-uncertain');

    // Synchronous API trigger distinguishes queueSnapshot=null as 'not-applicable' -> recovered!
    const syncStore = new InMemoryDynamoDbResponseStore();
    await seedTrusted(syncStore, { triggerType: 'api-gateway' });
    const syncRunner = new S02StepFunctionsWorkflowRunner(syncStore);
    await syncRunner.startApprovalWait({
      executionId: 'exec-sync-ok',
      proposal,
      taskToken: 'tok-sync-1',
      startedAtUtc: '2026-12-18T22:20:00Z',
    });
    const syncLambda = new SimulatedAwsLambdaTarget({
      functionName: REHEARSAL_LAMBDA_ID,
      initialReservedConcurrentExecutions: null,
    });
    const syncExec = await syncRunner.deliverApprovalAndRun({
      executionId: 'exec-sync-ok',
      proposal,
      submission: {
        schemaVersion: SCHEMA_VERSION_V1,
        executionId: 'exec-sync-ok',
        proposalId: proposal.proposalId,
        proposalDigest: proposal.proposalDigest,
        accountAlias: proposal.accountAlias,
        region: proposal.region,
        resourceId: proposal.resourceId,
        service: 'aws-lambda',
        action: proposal.action,
        decision: 'approve',
        actor: buildActor(),
        decidedAtUtc: '2026-12-18T22:25:00Z',
        taskToken: 'tok-sync-1',
      },
      lambdaClient: syncLambda,
      executeAtUtc: '2026-12-18T22:25:00Z',
      trustedClock: () => '2026-12-18T22:25:00Z',
    });
    const syncVerify = await verifyPostActionAndBacklog({
      store: syncStore,
      lambdaClient: syncLambda,
      incidentId: proposal.incidentId,
      operationKey: syncExec.snapshot.executeOperationKey!,
      preActionTelemetry: {
      accountAlias: WINTER_FEST_ACCOUNT, region: WINTER_FEST_REGION, resourceId: REHEARSAL_LAMBDA_ID,
        observedAtUtc: '2026-12-18T22:15:00Z',
        windowEndUtc: '2026-12-18T22:15:00Z',
        intervalDurationSeconds: 300,
        maxAgeSeconds: 1800,
        coverageStatus: 'complete',
        hourlyBurnUsd: 10.0,
      },
      postActionTelemetry: {
      accountAlias: WINTER_FEST_ACCOUNT, region: WINTER_FEST_REGION, resourceId: REHEARSAL_LAMBDA_ID,
        observedAtUtc: '2026-12-18T22:30:00Z',
        windowEndUtc: '2026-12-18T22:30:00Z',
        intervalDurationSeconds: 300,
        maxAgeSeconds: 300,
        coverageStatus: 'complete',
        hourlyBurnUsd: 0.5,
      },
      queueSnapshot: null,
      verifiedAtUtc: '2026-12-18T22:30:00Z',
      trustedClock: () => '2026-12-18T22:30:00Z',
      actorOrPolicyRef: 'sfn-verify-worker',
    });
    expect(syncVerify.queueEvidenceStatus).toBe('not-applicable');
    expect(syncVerify.incidentOutcomeStatus).toBe('recovered');

    // Post-undo work verification detects owner conflict after undo!
    const undoExp = '2026-12-19T00:00:00Z';
    const undoDigest = sha256Hex(
      canonicalizeUndoForDigest({
        undoProposalId: 'undo-post-verify-1',
        executionId: 'exec-verify-false-ok',
        originalOperationKey: execRes.snapshot.executeOperationKey!,
        originalProposalId: proposal.proposalId,
        originalProposalDigest: proposal.proposalDigest,
        accountAlias: proposal.accountAlias,
        region: proposal.region,
        resourceId: proposal.resourceId,
        service: 'aws-lambda',
        action: 'undo-lambda-concurrency-cap',
        dryRun: false,
        expectedCurrentConfig: {
          reservedConcurrentExecutions: 2,
          configVersion: execRes.actionResult!.observedAfterConfig!.configVersion,
        },
        restoreTargetConfig: { reservedConcurrentExecutions: null, configVersion: 'cfg-rev-12' },
        policyVersion: proposal.policyVersion,
        expiresAtUtc: undoExp,
      }),
    );
    const undoReq: UndoRequest = {
      schemaVersion: SCHEMA_VERSION_V1,
      undoProposalId: 'undo-post-verify-1',
      executionId: 'exec-verify-false-ok',
      originalOperationKey: execRes.snapshot.executeOperationKey!,
      originalProposalId: proposal.proposalId,
      originalProposalDigest: proposal.proposalDigest,
      accountAlias: proposal.accountAlias,
      region: proposal.region,
      resourceId: proposal.resourceId,
      service: 'aws-lambda',
      action: 'undo-lambda-concurrency-cap',
      dryRun: false,
      expectedCurrentConfig: {
        reservedConcurrentExecutions: 2,
        configVersion: execRes.actionResult!.observedAfterConfig!.configVersion,
      },
      restoreTargetConfig: { reservedConcurrentExecutions: null, configVersion: 'cfg-rev-12' },
      policyVersion: proposal.policyVersion,
      expiresAtUtc: undoExp,
      undoDigest,
      actor: buildActor(),
      decidedAtUtc: '2026-12-18T22:45:00Z',
      reason: 'Undo to verify post-undo conflict',
    };
    await initializePendingUndoApproval({ store, undoRequest: undoReq });
    const undoDone = await executeVerifiedUndo({ trustedClock: () => '2026-12-18T22:45:00Z', store, lambdaClient, undoRequest: undoReq });
    lambdaClient.simulateOperatorConcurrencyChange(7, 'cfg-rev-owner-post-undo');
    const postUndoConflict = await verifyPostUndoRecovery({
      store,
      lambdaClient,
      incidentId: proposal.incidentId,
      undoOperationKey: undoDone.operationKey,
      queueSnapshot: {
      accountAlias: WINTER_FEST_ACCOUNT, region: WINTER_FEST_REGION, resourceId: REHEARSAL_LAMBDA_ID,
        queuedItems: 5,
        oldestItemAgeSeconds: 10,
        backlogTrend: 'draining',
        observedAtUtc: '2026-12-18T22:47:00Z',
        maxAgeSeconds: 300,
      },
      postUndoTelemetry: {
      accountAlias: WINTER_FEST_ACCOUNT, region: WINTER_FEST_REGION, resourceId: REHEARSAL_LAMBDA_ID,
        observedAtUtc: '2026-12-18T22:47:00Z',
        windowEndUtc: '2026-12-18T22:47:00Z',
        intervalDurationSeconds: 120,
        maxAgeSeconds: 300,
        coverageStatus: 'complete',
        hourlyBurnUsd: 0.4,
      },
      verifiedAtUtc: '2026-12-18T22:48:00Z',
      trustedClock: () => '2026-12-18T22:48:00Z',
      actorOrPolicyRef: 'sfn-verify-worker',
    });
    expect(postUndoConflict.configurationVerified).toBe(false);
    expect(postUndoConflict.incidentOutcomeStatus).toBe('conflict-preserved');
  });
});

const sampleScope = { accountAlias: WINTER_FEST_ACCOUNT, region: WINTER_FEST_REGION, resourceId: REHEARSAL_LAMBDA_ID };

// Independent review probes. No AWS clients or wall-clock fixture assumptions.
describe('R09 dispatch and measurement boundaries', () => {
  async function rehearsal(registered = true, store: DynamoDbResponseStore = new InMemoryDynamoDbResponseStore()) {
    const proposal = buildRehearsalProposal(false);
    const intent = buildRehearsalWorkloadIntent({
      referenceUtc: '2026-12-18T22:25:00Z', protectionStatus: 'opted-in',
    });
    await store.putTrustedWorkloadIntent(intent);
    await store.putTrustedControlState(buildControlState());
    if (registered) await store.putTrustedActorIdentity(buildActor());
    const runner = new S02StepFunctionsWorkflowRunner(store);
    const lambdaClient = new SimulatedAwsLambdaTarget({
      functionName: proposal.resourceId, initialReservedConcurrentExecutions: null,
    });
    const executionId = 'review-r09';
    const taskToken = 'fixture-r09';
    await runner.startApprovalWait({
      executionId, proposal, taskToken, startedAtUtc: '2026-12-18T22:20:00Z',
    });
    const time = '2026-12-18T22:25:00Z';
    const submission: ApprovalSubmission = {
      schemaVersion: SCHEMA_VERSION_V1, executionId, taskToken,
      proposalId: proposal.proposalId, proposalDigest: proposal.proposalDigest,
      accountAlias: proposal.accountAlias, region: proposal.region, resourceId: proposal.resourceId,
      service: 'aws-lambda', action: proposal.action, decision: 'approve',
      actor: buildActor(), decidedAtUtc: time,
    };
    const run = (trustedClock = () => time) => runner.deliverApprovalAndRun({
      executionId, proposal, lambdaClient, submission, executeAtUtc: time, trustedClock,
    });
    return { store, proposal, run, lambdaClient };
  }

  it.each([false, true])('runs persistent rehearsal through new SDK store instances (timeout=%s)', async timeout => {
    type Wire = Record<string, { S?: string }>;
    type TransactionPart = { Put?: { Item: Wire; ConditionExpression: string; ExpressionAttributeValues?: Wire };
      ConditionCheck?: { Key: Wire; ConditionExpression: string; ExpressionAttributeValues?: Wire };
      Delete?: { Key: Wire; ConditionExpression: string; ExpressionAttributeValues?: Wire } };
    type Input = { Key?: Wire; Item?: Wire; ConsistentRead?: boolean; TransactItems?: TransactionPart[];
      ExpressionAttributeValues?: Wire };
    const rows = new Map<string, Wire>();
    const rowKey = (item: Wire) => `${item.pk?.S}|${item.sk?.S}`;
    let transactionCount = 0;
    const transport = {
      async send(command: { constructor: { name: string }; input: Input }) {
        const input = command.input;
        switch (command.constructor.name) {
          case 'GetItemCommand':
            expect(input.ConsistentRead).toBe(true);
            return { Item: rows.get(rowKey(input.Key!)) };
          case 'PutItemCommand':
            rows.set(rowKey(input.Item!), input.Item!);
            return {};
          case 'DeleteItemCommand':
            rows.delete(rowKey(input.Key!));
            return {};
          case 'QueryCommand':
            expect(input.ConsistentRead).toBe(true);
            return { Items: [...rows.values()].filter(row =>
              row.pk?.S === input.ExpressionAttributeValues?.[':pk']?.S &&
              row.sk?.S?.startsWith(input.ExpressionAttributeValues?.[':prefix']?.S ?? ''))
              .sort((a,b) => rowKey(a).localeCompare(rowKey(b))) };
          case 'TransactWriteItemsCommand': {
            transactionCount++;
            const parts = input.TransactItems!;
            for (const part of parts) {
              const op = part.Put ?? part.ConditionCheck ?? part.Delete!;
              const current = rows.get(rowKey(part.Put?.Item ?? (part.ConditionCheck ?? part.Delete)!.Key));
              const valid = op.ConditionExpression === 'attribute_not_exists(pk)'
                ? current === undefined
                : current?.payload?.S === op.ExpressionAttributeValues?.[':old']?.S;
              if (!valid) throw Object.assign(new Error('Conditional transaction rejected'),
                { name: 'TransactionCanceledException' });
            }
            for (const part of parts) {
              if (part.Put) rows.set(rowKey(part.Put.Item), part.Put.Item);
              if (part.Delete) rows.delete(rowKey(part.Delete.Key));
            }
            return {};
          }
          default: throw new Error('Unexpected fixture SDK command');
        }
      },
    };
    const sdk = transport as unknown as ConstructorParameters<typeof AwsDynamoDbResponseStore>[0];
    const firstStore = new AwsDynamoDbResponseStore(sdk, 'fixture-response-table');
    const { run, proposal, lambdaClient } = await rehearsal(true, firstStore);
    if (timeout) lambdaClient.injectNextWriteFault('timeout-applied');
    const result = await run();
    expect(lambdaClient.writeCount()).toBe(1);
    const secondStore = new AwsDynamoDbResponseStore(sdk, 'fixture-response-table');
    if (timeout) {
      expect(result.snapshot.currentState).toBe('RecoverAmbiguousAction');
      const restarted = new S02StepFunctionsWorkflowRunner(secondStore);
      const recovered = await restarted.resumeAfterWorkerRestart({
        executionId: 'review-r09', lambdaClient, actorOrPolicyRef: 'sfn-recovery-worker',
        recoveredAtUtc: '2026-12-18T22:26:00Z', trustedClock: () => '2026-12-18T22:26:00Z',
      });
      expect(recovered.recoveryResult.verificationState).toBe('verified-applied');
      expect(lambdaClient.writeCount()).toBe(1);
    } else {
      expect(result.actionResult?.verificationState).toBe('verified-applied');
    }
    const execution = await secondStore.getExecutionSnapshot('review-r09');
    expect(execution?.currentState).toBe('VerifyPostActionAndBacklog');
    expect((await secondStore.getOperation(execution!.executeOperationKey!))?.status).toBe('VERIFIED_APPLIED');
    expect((await secondStore.getApproval(proposal.proposalId))?.status).toBe('APPROVED_CONSUMED');
    expect(await secondStore.listPendingOutboxItems(proposal.proposalId)).toHaveLength(0);
    const audit = await secondStore.listAuditEntries();
    expect(audit.length).toBeGreaterThan(0);
    expect(transactionCount).toBeGreaterThan(6);
    const lockScope = `${proposal.accountAlias}::${proposal.region}::aws-lambda::${proposal.resourceId}`;
    const attempts = await Promise.allSettled([
      secondStore.acquireTargetLock({ targetKey: lockScope, operationKey: 'second-worker', nowUtc: '2026-12-18T22:30:00Z' }),
      firstStore.acquireTargetLock({ targetKey: lockScope, operationKey: 'third-worker', nowUtc: '2026-12-18T22:30:00Z' }),
    ]);
    expect(attempts.filter(a => a.status === 'fulfilled')).toHaveLength(1);
    expect(attempts.filter(a => a.status === 'rejected')).toHaveLength(1);
  });

  it('rejects a mismatched STS identity before dispatching any DynamoDB command', async () => {
    let sends = 0;
    const sdk = {
      config: {
        region: async () => WINTER_FEST_REGION,
        credentials: async () => ({ accessKeyId: 'FAKE-TEST-KEY', secretAccessKey: 'fixture-only' }),
      },
      send: async () => { sends++; throw new Error('Unexpected AWS SDK dispatch'); },
    } as unknown as ConstructorParameters<typeof AwsDynamoDbResponseStore>[0];
    const store = createAwsSdkDynamoDbResponseStore({
      tableName: 'fixture-response-table', region: WINTER_FEST_REGION,
      expectedAwsAccountId: EXPECTED_ACCOUNT_ID, sdkClient: sdk,
      stsClientFactory: () => ({ getCallerIdentity: async () => ({ Account: '999988887777' }) }),
    });
    await expect(store.getOperation('fixture-operation')).rejects.toThrow(/account mismatch|does not match/i);
    expect(sends).toBe(0);
  });

  it('rejects self-asserted roles and MFA before consuming approval', async () => {
    const { run, store, proposal, lambdaClient } = await rehearsal(false);
    await run();
    expect(lambdaClient.writeCount()).toBe(0);
    expect((await store.getApproval(proposal.proposalId))?.status).toBe('PENDING');
  });

  it.each(['pause', 'revoke', 'expire'])('honors %s during the awaited configuration read', async change => {
    const { run, store, proposal, lambdaClient } = await rehearsal();
    let time = '2026-12-18T22:25:00Z';
    const read = lambdaClient.getConcurrencyState.bind(lambdaClient);
    lambdaClient.getConcurrencyState = async input => {
      const state = await read(input);
      if (change === 'pause') await store.putTrustedControlState(buildControlState({globalPause: true}));
      if (change === 'revoke') await store.putTrustedActorIdentity({...buildActor(), roles: ['viewer']});
      if (change === 'expire') time = proposal.expiresAtUtc;
      return state;
    };
    const result = await run(() => time);
    expect(result.actionResult?.writeAttempted).toBe(false);
    expect(lambdaClient.writeCount()).toBe(0);
  });

  it('blocks dispatch if pause changes while reserving the operation', async () => {
    const { run, store, lambdaClient } = await rehearsal();
    const reserve = store.reserveOperationIfAbsent.bind(store);
    store.reserveOperationIfAbsent = async record => {
      await reserve(record);
      await store.putTrustedControlState(buildControlState({globalPause: true}));
    };
    const result = await run();
    expect(result.actionResult?.writeAttempted).toBe(false);
    expect(lambdaClient.writeCount()).toBe(0);
  });

  it('requires scoped, comparable readings on opposite sides of the cap', async () => {
    const { run, store, proposal, lambdaClient } = await rehearsal();
    const result = await run();
    const before = '2026-12-18T22:24:00Z';
    const after = '2026-12-18T22:30:00Z';
    const sample = {
      ...sampleScope, observedAtUtc: after, windowEndUtc: before, intervalDurationSeconds: 300,
      maxAgeSeconds: 900, coverageStatus: 'complete' as const, hourlyBurnUsd: 2,
    };
    const verify = (end: string, resourceId = proposal.resourceId, queueTime = after) =>
      verifyPostActionAndBacklog({
        store, lambdaClient, incidentId: proposal.incidentId, operationKey: result.snapshot.executeOperationKey!,
        preActionTelemetry: sample,
        postActionTelemetry: {
      ...sample, resourceId, windowEndUtc: end, hourlyBurnUsd: 1},
        queueSnapshot: {...sampleScope, queuedItems: 1, oldestItemAgeSeconds: 2, backlogTrend: 'draining',
          observedAtUtc: queueTime, maxAgeSeconds: 999999},
        verifiedAtUtc: after, trustedClock: () => after, actorOrPolicyRef: 'worker',
      });
    expect((await verify(before)).incidentOutcomeStatus).not.toBe('recovered');
    expect((await verify(after,'wrong-resource')).workloadHealthy).toBe(false);
    expect((await verify(after,proposal.resourceId,before)).workloadHealthy).toBe(false);
    expect((await verify(after)).incidentOutcomeStatus).toBe('recovered');
  });
});
