import { describe, expect, it } from 'vitest';
import {
  canonicalizeProposalForDigest,
  canonicalizeUndoForDigest,
  parseProposal,
  SCHEMA_VERSION_V1,
  type ApprovalSubmission,
  type FollowUpQueueSample,
  type FollowUpTelemetrySample,
  type Proposal,
  type ResponseControlState,
  type UndoRequest,
} from '@credit-guard/contracts';
import type { LambdaClient } from '@credit-guard/collectors';
import {
  LIVESTREAM_LAMBDA_ID,
  PRICE_CATALOG_V1,
  REHEARSAL_LAMBDA_ID,
  WINTER_FEST_ACCOUNT,
  WINTER_FEST_REGION,
  buildRehearsalWorkloadIntent,
  buildSpikeObservations,
  evaluateLambdaSpikeScenario,
} from '@credit-guard/estimator';
import { synthCreditGuardS02ResponseTemplate } from '@credit-guard/infra';
import {
  InMemoryDynamoDbResponseStore,
  InvestigatorBoundaryViolationError,
  S02StepFunctionsWorkflowRunner,
  SimulatedAwsLambdaTarget,
  buildDefaultCedarPolicySet,
  buildS02ApprovalStateMachineDefinition,
  consumeSingleUseApproval,
  createAwsSdkLambdaConcurrencyControlClient,
  evaluateCedarPolicy,
  executeAuthorizedProposal,
  executeVerifiedUndo,
  initializePendingApproval,
  initializePendingUndoApproval,
  prepareInvestigatorProposalForWorkflow,
  proposeStandingPolicyAfterCleanApprovals,
  sha256Hex,
  verifyAuditChain,
} from '@credit-guard/response';

const EXPECTED_ACCOUNT_ID = '111122223333';
const WRONG_ACCOUNT_ID = '999988887777';
const POLICY_VERSION = 'cedar-v1.0.0-ask-default';

function buildControlState(overrides?: {
  readonly protectionStatus?: ResponseControlState['protectionStatus'];
  readonly globalPause?: boolean;
  readonly dryRun?: boolean;
  readonly emergencyBrakeEnabled?: boolean;
  readonly policyVersion?: string;
  readonly standingPolicies?: ResponseControlState['standingPolicies'];
  readonly resourceId?: string;
}): ResponseControlState {
  const resourceId = overrides?.resourceId ?? REHEARSAL_LAMBDA_ID;
  const policyVersion = overrides?.policyVersion ?? POLICY_VERSION;
  return {
    schemaVersion: SCHEMA_VERSION_V1,
    accountAlias: WINTER_FEST_ACCOUNT,
    expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
    region: WINTER_FEST_REGION,
    resourceId,
    protectionStatus: overrides?.protectionStatus ?? 'opted-in',
    globalPause: overrides?.globalPause ?? false,
    dryRun: overrides?.dryRun ?? false,
    emergencyBrakeEnabled: overrides?.emergencyBrakeEnabled ?? true,
    policyVersion,
    standingPolicies: overrides?.standingPolicies ?? [],
    cedarPolicySet: buildDefaultCedarPolicySet({
      policyVersion,
      accountAlias: WINTER_FEST_ACCOUNT,
      region: WINTER_FEST_REGION,
      resourceId,
      maxConcurrencyCap: 10,
    }),
    updatedAtUtc: '2026-12-18T22:20:00Z',
  };
}

function buildHumanActor(overrides?: {
  readonly actorId?: string;
  readonly accountAlias?: string;
  readonly expectedAwsAccountId?: string;
  readonly roles?: string[];
  readonly mfaVerified?: boolean;
  readonly sessionExpiresAtUtc?: string;
}): ApprovalSubmission['actor'] {
  return {
    actorId: overrides?.actorId ?? 'operator-winter-fest',
    actorType: 'human-operator',
    accountAlias: overrides?.accountAlias ?? WINTER_FEST_ACCOUNT,
    expectedAwsAccountId: overrides?.expectedAwsAccountId ?? EXPECTED_ACCOUNT_ID,
    roles: overrides?.roles ?? ['credit-guard:approver', 'credit-guard:undo-operator'],
    authenticatedAtUtc: '2026-12-18T22:00:00Z',
    sessionExpiresAtUtc: overrides?.sessionExpiresAtUtc ?? '2026-12-19T02:00:00Z',
    mfaVerified: overrides?.mfaVerified ?? true,
  };
}

function generateExecutableProposalFromInvestigator(overrides?: {
  readonly reservedConcurrentExecutions?: number | null;
  readonly configVersion?: string;
  readonly resourceId?: string;
  readonly protectionStatus?: 'protected' | 'opted-in' | 'unmanaged' | 'guard-infrastructure';
  readonly dryRun?: boolean;
}): Proposal {
  const referenceUtc = '2026-12-18T22:16:00Z';
  const baseIntent = buildRehearsalWorkloadIntent({
    referenceUtc,
    protectionStatus: overrides?.protectionStatus ?? 'opted-in',
    resourceId: overrides?.resourceId ?? REHEARSAL_LAMBDA_ID,
  });
  const intent = {
    ...baseIntent,
    currentConfig: {
      reservedConcurrentExecutions: overrides?.reservedConcurrentExecutions ?? null,
      configVersion: overrides?.configVersion ?? 'cfg-rev-12',
      observedAtUtc: '2026-12-18T22:15:00Z',
      maxAgeSeconds: 300,
    },
  };
  const observations = buildSpikeObservations({
    prefix: 's02-response',
    resourceId: overrides?.resourceId ?? REHEARSAL_LAMBDA_ID,
    baseHourUtc: '2026-12-18T22:00:00Z',
  });
  const evalResult = evaluateLambdaSpikeScenario({
    observations,
    catalog: PRICE_CATALOG_V1,
    intent,
    referenceUtc,
    horizonHours: 12,
    dryRun: overrides?.dryRun ?? false,
  });
  if (!evalResult.proposal) {
    throw new Error('Expected eligible spike proposal from deterministic investigator');
  }
  return evalResult.proposal;
}

function buildSubmission(
  proposal: Proposal,
  overrides?: {
    readonly executionId?: string;
    readonly decision?: 'approve' | 'decline';
    readonly decidedAtUtc?: string;
    readonly proposalDigest?: string;
    readonly resourceId?: string;
    readonly actor?: ApprovalSubmission['actor'];
    readonly taskToken?: string;
  },
): ApprovalSubmission {
  return {
    schemaVersion: SCHEMA_VERSION_V1,
    ...(overrides?.executionId !== undefined ? { executionId: overrides.executionId } : {}),
    proposalId: proposal.proposalId,
    proposalDigest: overrides?.proposalDigest ?? proposal.proposalDigest,
    accountAlias: proposal.accountAlias,
    region: proposal.region,
    resourceId: overrides?.resourceId ?? proposal.resourceId,
    service: 'aws-lambda',
    action: proposal.action,
    decision: overrides?.decision ?? 'approve',
    actor: overrides?.actor ?? buildHumanActor(),
    decidedAtUtc: overrides?.decidedAtUtc ?? '2026-12-18T22:25:00Z',
    taskToken: overrides?.taskToken ?? `tok-${proposal.proposalId}`,
  };
}

function buildSignedUndoRequest(params: {
  readonly undoProposalId?: string;
  readonly executionId: string;
  readonly originalOperationKey: string;
  readonly proposal: Proposal;
  readonly expectedCurrentConfig: {
    readonly reservedConcurrentExecutions: number | null;
    readonly configVersion: string;
  };
  readonly restoreTargetConfig: {
    readonly reservedConcurrentExecutions: number | null;
    readonly configVersion: string;
  };
  readonly actor?: ApprovalSubmission['actor'];
  readonly decidedAtUtc?: string;
  readonly expiresAtUtc?: string;
  readonly dryRun?: boolean;
}): UndoRequest {
  const undoProposalId = params.undoProposalId ?? `undo-${params.originalOperationKey}`;
  const expiresAtUtc = params.expiresAtUtc ?? '2026-12-19T00:00:00Z';
  const dryRun = params.dryRun ?? false;
  const undoDigest = sha256Hex(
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
      dryRun,
      expectedCurrentConfig: params.expectedCurrentConfig,
      restoreTargetConfig: params.restoreTargetConfig,
      policyVersion: params.proposal.policyVersion,
      expiresAtUtc,
    }),
  );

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
    dryRun,
    expectedCurrentConfig: params.expectedCurrentConfig,
    restoreTargetConfig: params.restoreTargetConfig,
    policyVersion: params.proposal.policyVersion,
    expiresAtUtc,
    undoDigest,
    actor: params.actor ?? buildHumanActor(),
    decidedAtUtc: params.decidedAtUtc ?? '2026-12-18T22:45:00Z',
    reason: 'Operator verified spike recovery and requests concurrency restoration.',
  };
}

async function seedTrustedStore(
  store: InMemoryDynamoDbResponseStore,
  params: {
    readonly intent: ReturnType<typeof buildRehearsalWorkloadIntent>;
    readonly controlState: ResponseControlState;
    readonly actor?: ApprovalSubmission['actor'];
  },
): Promise<void> {
  await store.putTrustedWorkloadIntent(params.intent);
  await store.putTrustedControlState(params.controlState);
  await store.putTrustedActorIdentity(params.actor ?? buildHumanActor());
}

const FRESH_PRE_TELEMETRY: FollowUpTelemetrySample = {
      accountAlias: WINTER_FEST_ACCOUNT, region: WINTER_FEST_REGION, resourceId: REHEARSAL_LAMBDA_ID,
  observedAtUtc: '2026-12-18T22:15:00Z',
  windowEndUtc: '2026-12-18T22:15:00Z',
  intervalDurationSeconds: 900,
  maxAgeSeconds: 1800,
  coverageStatus: 'complete',
  hourlyBurnUsd: 30.12,
};

const FRESH_POST_TELEMETRY: FollowUpTelemetrySample = {
      accountAlias: WINTER_FEST_ACCOUNT, region: WINTER_FEST_REGION, resourceId: REHEARSAL_LAMBDA_ID,
  observedAtUtc: '2026-12-18T22:30:00Z',
  windowEndUtc: '2026-12-18T22:30:00Z',
  intervalDurationSeconds: 300,
  maxAgeSeconds: 300,
  coverageStatus: 'complete',
  hourlyBurnUsd: 0.18,
};

describe('S02 approval, Step Functions Standard, DynamoDB, Cedar, read-back recovery, and verified undo (A01-A09)', () => {
  it('S02 end-to-end: preserves growing backlog warning, verifies post-undo work, and restores absent (null) vs zero (0) vs positive concurrency distinctly (A09)', async () => {
    const controlState = buildControlState();
    const intent = buildRehearsalWorkloadIntent({
      referenceUtc: '2026-12-18T22:25:00Z',
      protectionStatus: 'opted-in',
    });

    // Run 1: Original concurrency absent (null) -> undo calls DeleteFunctionConcurrency + verifies work recovery
    const storeAbsent = new InMemoryDynamoDbResponseStore();
    await seedTrustedStore(storeAbsent, { intent, controlState });
    const runnerAbsent = new S02StepFunctionsWorkflowRunner(storeAbsent);
    const lambdaAbsent = new SimulatedAwsLambdaTarget({
      functionName: REHEARSAL_LAMBDA_ID,
      initialReservedConcurrentExecutions: null,
      initialConfigVersion: 'cfg-rev-12',
    });

    const proposalAbsent = generateExecutableProposalFromInvestigator({
      reservedConcurrentExecutions: null,
      configVersion: 'cfg-rev-12',
    });
    expect(() =>
      prepareInvestigatorProposalForWorkflow({ ...proposalAbsent, mode: 'auto' } as unknown),
    ).toThrow(InvestigatorBoundaryViolationError);

    await runnerAbsent.startApprovalWait({
      executionId: 'exec-s02-absent',
      proposal: proposalAbsent,
      taskToken: 'tok-absent-1',
      startedAtUtc: '2026-12-18T22:20:00Z',
    });

    const { snapshot: postExecSnap, actionResult } = await runnerAbsent.deliverApprovalAndRun({
      executionId: 'exec-s02-absent',
      proposal: proposalAbsent,
      submission: buildSubmission(proposalAbsent, {
        executionId: 'exec-s02-absent',
        taskToken: 'tok-absent-1',
      }),
      lambdaClient: lambdaAbsent,
      executeAtUtc: '2026-12-18T22:25:00Z',
      trustedClock: () => '2026-12-18T22:25:00Z',
    });

    expect(postExecSnap.currentState).toBe('VerifyPostActionAndBacklog');
    expect(actionResult?.verificationState).toBe('verified-applied');
    expect(actionResult?.mutationConfirmed).toBe(true);
    expect(actionResult?.observedAfterConfig?.reservedConcurrentExecutions).toBe(2);

    // Follow-up check: cap verified & burn fell, but queue is still growing -> keep incident open!
    const { snapshot: followUpSnap, verification } = await runnerAbsent.runFollowUpVerification({
      executionId: 'exec-s02-absent',
      lambdaClient: lambdaAbsent,
      preActionTelemetry: FRESH_PRE_TELEMETRY,
      postActionTelemetry: FRESH_POST_TELEMETRY,
      queueSnapshot: {
      accountAlias: WINTER_FEST_ACCOUNT, region: WINTER_FEST_REGION, resourceId: REHEARSAL_LAMBDA_ID,
        queuedItems: 220,
        oldestItemAgeSeconds: 185,
        backlogTrend: 'growing',
        observedAtUtc: '2026-12-18T22:30:00Z',
        maxAgeSeconds: 300,
      },
      verifiedAtUtc: '2026-12-18T22:30:00Z',
      trustedClock: () => '2026-12-18T22:30:00Z',
      actorOrPolicyRef: 'sfn-verify-worker',
    });
    expect(verification.configurationVerified).toBe(true);
    expect(verification.burnReductionVerified).toBe(true);
    expect(verification.workloadHealthy).toBe(false);
    expect(verification.incidentOutcomeStatus).toBe('open-backlog-growing');
    expect(followUpSnap.currentState).toBe('AwaitingExplicitUndo');

    // Explicit Undo -> DeleteFunctionConcurrency restores absent (null)
    const undoReqAbsent = buildSignedUndoRequest({
      executionId: 'exec-s02-absent',
      originalOperationKey: postExecSnap.executeOperationKey!,
      proposal: proposalAbsent,
      expectedCurrentConfig: {
        reservedConcurrentExecutions: 2,
        configVersion: actionResult!.observedAfterConfig!.configVersion,
      },
      restoreTargetConfig: {
        reservedConcurrentExecutions: null,
        configVersion: 'cfg-rev-12',
      },
    });
    await initializePendingUndoApproval({ store: storeAbsent, undoRequest: undoReqAbsent });

    const { snapshot: undoneSnap, undoResult } = await runnerAbsent.executeUndoInWorkflow({ trustedClock: () => '2026-12-18T22:45:00Z',
      executionId: 'exec-s02-absent',
      undoRequest: undoReqAbsent,
      lambdaClient: lambdaAbsent,
    });
    expect(undoneSnap.currentState).toBe('VerifyUndoReadBack');
    expect(undoResult.verificationState).toBe('verified-applied');
    expect(undoResult.observedAfterConfig?.reservedConcurrentExecutions).toBeNull();
    expect(lambdaAbsent.callHistory.some((c) => c.method === 'deleteFunctionConcurrency')).toBe(
      true,
    );

    // Post-undo work verification confirms draining workload & restored setting -> Completed
    const postUndoQueue: FollowUpQueueSample = {
      accountAlias: WINTER_FEST_ACCOUNT, region: WINTER_FEST_REGION, resourceId: REHEARSAL_LAMBDA_ID,
      queuedItems: 12,
      oldestItemAgeSeconds: 18,
      backlogTrend: 'draining',
      observedAtUtc: '2026-12-18T22:47:00Z',
      maxAgeSeconds: 300,
    };
    const { snapshot: completedSnap, verification: postUndoVerify } =
      await runnerAbsent.runPostUndoVerification({
        executionId: 'exec-s02-absent',
        lambdaClient: lambdaAbsent,
        queueSnapshot: postUndoQueue,
        postUndoTelemetry: {
      accountAlias: WINTER_FEST_ACCOUNT, region: WINTER_FEST_REGION, resourceId: REHEARSAL_LAMBDA_ID,
          observedAtUtc: '2026-12-18T22:47:30Z',
          windowEndUtc: '2026-12-18T22:47:30Z',
          intervalDurationSeconds: 120,
          maxAgeSeconds: 300,
          coverageStatus: 'complete',
          hourlyBurnUsd: 0.25,
        },
        verifiedAtUtc: '2026-12-18T22:48:00Z',
        trustedClock: () => '2026-12-18T22:48:00Z',
        actorOrPolicyRef: 'sfn-verify-worker',
      });
    expect(completedSnap.currentState).toBe('Completed');
    expect(postUndoVerify.configurationVerified).toBe(true);
    expect(postUndoVerify.workloadHealthy).toBe(true);
    expect(postUndoVerify.incidentOutcomeStatus).toBe('recovered');

    const auditVerify = verifyAuditChain(await storeAbsent.listAuditEntries());
    expect(auditVerify.valid).toBe(true);
    expect(auditVerify.verifiedCount).toBe(5);

    // Run 2: Original concurrency was explicit 0 -> undo MUST call PutFunctionConcurrency(0), NOT Delete
    const storeZero = new InMemoryDynamoDbResponseStore();
    const zeroIntent = {
      ...intent,
      currentConfig: {
        reservedConcurrentExecutions: 0,
        configVersion: 'cfg-rev-12',
        observedAtUtc: '2026-12-18T22:24:00Z',
        maxAgeSeconds: 300,
      },
    };
    await seedTrustedStore(storeZero, { intent: zeroIntent, controlState });
    const runnerZero = new S02StepFunctionsWorkflowRunner(storeZero);
    const lambdaZero = new SimulatedAwsLambdaTarget({
      functionName: REHEARSAL_LAMBDA_ID,
      initialReservedConcurrentExecutions: 0,
      initialConfigVersion: 'cfg-rev-12',
    });
    const zeroPreState = { reservedConcurrentExecutions: 0, configVersion: 'cfg-rev-12' };
    const zeroDigest = sha256Hex(
      canonicalizeProposalForDigest({
        accountAlias: WINTER_FEST_ACCOUNT,
        region: WINTER_FEST_REGION,
        resourceId: REHEARSAL_LAMBDA_ID,
        service: 'aws-lambda',
        mode: 'ask',
        dryRun: false,
        action: 'set-lambda-concurrency-cap',
        parameters: { reservedConcurrentExecutions: 2 },
        observedPreState: zeroPreState,
        policyVersion: POLICY_VERSION,
        expiresAtUtc: '2026-12-19T02:00:00Z',
      }),
    );
    const proposalZero = parseProposal({
      ...proposalAbsent,
      proposalId: 'prop-s02-zero-explicit',
      observedPreState: zeroPreState,
      dryRun: false,
      expiresAtUtc: '2026-12-19T02:00:00Z',
      proposalDigest: zeroDigest,
    });
    await runnerZero.startApprovalWait({
      executionId: 'exec-s02-zero',
      proposal: proposalZero,
      taskToken: 'tok-zero-1',
      startedAtUtc: '2026-12-18T22:20:00Z',
    });
    const execZero = await runnerZero.deliverApprovalAndRun({
      executionId: 'exec-s02-zero',
      proposal: proposalZero,
      submission: buildSubmission(proposalZero, {
        executionId: 'exec-s02-zero',
        taskToken: 'tok-zero-1',
      }),
      lambdaClient: lambdaZero,
      executeAtUtc: '2026-12-18T22:25:00Z',
      trustedClock: () => '2026-12-18T22:25:00Z',
    });
    expect(execZero.actionResult?.observedAfterConfig?.reservedConcurrentExecutions).toBe(2);

    const undoReqZero = buildSignedUndoRequest({
      executionId: 'exec-s02-zero',
      originalOperationKey: execZero.snapshot.executeOperationKey!,
      proposal: proposalZero,
      expectedCurrentConfig: {
        reservedConcurrentExecutions: 2,
        configVersion: execZero.actionResult!.observedAfterConfig!.configVersion,
      },
      restoreTargetConfig: zeroPreState,
    });
    await initializePendingUndoApproval({ store: storeZero, undoRequest: undoReqZero });
    const undoZero = await runnerZero.executeUndoInWorkflow({ trustedClock: () => '2026-12-18T22:45:00Z',
      executionId: 'exec-s02-zero',
      undoRequest: undoReqZero,
      lambdaClient: lambdaZero,
    });
    expect(undoZero.undoResult.verificationState).toBe('verified-applied');
    expect(undoZero.undoResult.observedAfterConfig?.reservedConcurrentExecutions).toBe(0);
    expect(lambdaZero.callHistory.some((c) => c.method === 'deleteFunctionConcurrency')).toBe(
      false,
    );
    expect(
      lambdaZero.callHistory.filter((c) => c.method === 'putFunctionConcurrency').map((c) => c.value),
    ).toEqual([2, 0]);
  });

  it('A01 & A02: denies protected workloads, active protected slots, Guard infra, dry-run, and global pause at pre-write check with zero writes', async () => {
    const proposal = generateExecutableProposalFromInvestigator();
    const controlOk = buildControlState();
    const actor = buildHumanActor();

    const makeApprovedStore = async (
      freshIntent: ReturnType<typeof buildRehearsalWorkloadIntent>,
      freshControl: ResponseControlState,
    ) => {
      const store = new InMemoryDynamoDbResponseStore();
      await seedTrustedStore(store, { intent: freshIntent, controlState: freshControl, actor });
      await initializePendingApproval({ store, proposal });
      const consumed = await consumeSingleUseApproval({
        store,
        proposal,
        submission: buildSubmission(proposal),
        trustedClock: () => '2026-12-18T22:25:00Z',
      });
      return { store, opKey: consumed.operationKey! };
    };

    const lambdaProtected = new SimulatedAwsLambdaTarget({
      functionName: REHEARSAL_LAMBDA_ID,
      initialReservedConcurrentExecutions: null,
    });

    // A01: protected status
    const protCtx = await makeApprovedStore(
      buildRehearsalWorkloadIntent({ referenceUtc: '2026-12-18T22:25:00Z', protectionStatus: 'protected' }),
      controlOk,
    );
    const protectedRes = await executeAuthorizedProposal({
      store: protCtx.store,
      lambdaClient: lambdaProtected,
      proposal,
      operationKey: protCtx.opKey,
      authorizationMode: 'human-approval',
      actorOrPolicyRef: actor.actorId,
      nowUtc: '2026-12-18T22:25:00Z',
      trustedClock: () => '2026-12-18T22:25:00Z',
    });
    expect(protectedRes.outcome).toBe('denied-protected');
    expect(protectedRes.verificationState).toBe('not-attempted');
    expect(protectedRes.unchangedStateConfirmed).toBe(true);

    // A01: active protected live slot window (18:00-21:00Z)
    const slotCtx = await makeApprovedStore(
      { ...buildRehearsalWorkloadIntent({ referenceUtc: '2026-12-18T22:25:00Z', protectionStatus: 'opted-in' }), protectedWindows: [{ startUtc: '2026-12-18T22:20:00Z', endUtc: '2026-12-18T22:35:00Z' }] },
      controlOk,
    );
    const activeSlotRes = await executeAuthorizedProposal({
      store: slotCtx.store,
      lambdaClient: lambdaProtected,
      proposal,
      operationKey: slotCtx.opKey,
      authorizationMode: 'human-approval',
      actorOrPolicyRef: actor.actorId,
      nowUtc: '2026-12-18T22:25:00Z',
      trustedClock: () => '2026-12-18T22:25:00Z',
    });
    expect(activeSlotRes.outcome).toBe('denied-protected');

    // A01: Guard's own infrastructure
    const guardCtx = await makeApprovedStore(
      buildRehearsalWorkloadIntent({
        referenceUtc: '2026-12-18T22:25:00Z',
        protectionStatus: 'guard-infrastructure',
      }),
      controlOk,
    );
    const guardRes = await executeAuthorizedProposal({
      store: guardCtx.store,
      lambdaClient: lambdaProtected,
      proposal,
      operationKey: guardCtx.opKey,
      authorizationMode: 'human-approval',
      actorOrPolicyRef: actor.actorId,
      nowUtc: '2026-12-18T22:25:00Z',
      trustedClock: () => '2026-12-18T22:25:00Z',
    });
    expect(guardRes.outcome).toBe('denied-protected');

    // A02: Dry-run and Global Pause
    const intentOk = buildRehearsalWorkloadIntent({
      referenceUtc: '2026-12-18T22:25:00Z',
      protectionStatus: 'opted-in',
    });
    const dryCtx = await makeApprovedStore(intentOk, buildControlState({ dryRun: true }));
    const dryRunRes = await executeAuthorizedProposal({
      store: dryCtx.store,
      lambdaClient: lambdaProtected,
      proposal,
      operationKey: dryCtx.opKey,
      authorizationMode: 'human-approval',
      actorOrPolicyRef: actor.actorId,
      nowUtc: '2026-12-18T22:25:00Z',
      trustedClock: () => '2026-12-18T22:25:00Z',
    });
    expect(dryRunRes.outcome).toBe('denied-dry-run-or-paused');
    expect(dryRunRes.writeAttempted).toBe(false);

    const pauseCtx = await makeApprovedStore(intentOk, buildControlState({ globalPause: true }));
    const pausedRes = await executeAuthorizedProposal({
      store: pauseCtx.store,
      lambdaClient: lambdaProtected,
      proposal,
      operationKey: pauseCtx.opKey,
      authorizationMode: 'human-approval',
      actorOrPolicyRef: actor.actorId,
      nowUtc: '2026-12-18T22:25:00Z',
      trustedClock: () => '2026-12-18T22:25:00Z',
    });
    expect(pausedRes.outcome).toBe('denied-dry-run-or-paused');
    expect(lambdaProtected.writeCount()).toBe(0);
  });

  it('A03 & A04: rejects unauthenticated/wrong-account/declined/expired approvals, approval reuse, digest tampering, and lock races', async () => {
    const proposal = generateExecutableProposalFromInvestigator();
    const controlState = buildControlState();
    const intent = buildRehearsalWorkloadIntent({
      referenceUtc: '2026-12-18T22:25:00Z',
      protectionStatus: 'opted-in',
    });

    const store1 = new InMemoryDynamoDbResponseStore();
    await store1.putTrustedControlState(controlState);
    await store1.putTrustedWorkloadIntent(intent);
    await initializePendingApproval({ store: store1, proposal });

    const unauth = await consumeSingleUseApproval({
      store: store1,
      proposal,
      submission: buildSubmission(proposal, { actor: buildHumanActor({ mfaVerified: false }) }),
      trustedClock: () => '2026-12-18T22:25:00Z',
    });
    expect(unauth.accepted).toBe(false);
    expect(unauth.outcome).toBe('denied-unauthenticated-actor');

    await store1.putTrustedActorIdentity(buildHumanActor());
    const wrongAcct = await consumeSingleUseApproval({
      store: store1,
      proposal,
      submission: buildSubmission(proposal, {
        actor: buildHumanActor({ expectedAwsAccountId: WRONG_ACCOUNT_ID }),
      }),
      trustedClock: () => '2026-12-18T22:25:00Z',
    });
    expect(wrongAcct.accepted).toBe(false);
    expect(wrongAcct.outcome).toBe('denied-wrong-account');

    const tamperedProposal = { ...proposal, parameters: { reservedConcurrentExecutions: 0 } };
    const tampered = await consumeSingleUseApproval({
      store: store1,
      proposal: tamperedProposal,
      submission: buildSubmission(proposal),
      trustedClock: () => '2026-12-18T22:25:00Z',
    });
    expect(tampered.accepted).toBe(false);
    expect(tampered.outcome).toBe('denied-digest-mismatch');

    const expired = await consumeSingleUseApproval({
      store: store1,
      proposal,
      submission: buildSubmission(proposal, { decidedAtUtc: proposal.expiresAtUtc }),
      trustedClock: () => proposal.expiresAtUtc,
    });
    expect(expired.accepted).toBe(false);
    expect(expired.outcome).toBe('denied-expired');

    const store2 = new InMemoryDynamoDbResponseStore();
    await seedTrustedStore(store2, { intent, controlState });
    await initializePendingApproval({ store: store2, proposal });
    const declined = await consumeSingleUseApproval({
      store: store2,
      proposal,
      submission: buildSubmission(proposal, { decision: 'decline' }),
      trustedClock: () => '2026-12-18T22:25:00Z',
    });
    expect(declined.accepted).toBe(false);
    expect(declined.outcome).toBe('denied-declined');

    const store3 = new InMemoryDynamoDbResponseStore();
    await seedTrustedStore(store3, { intent, controlState });
    await initializePendingApproval({ store: store3, proposal });
    const firstConsume = await consumeSingleUseApproval({
      store: store3,
      proposal,
      submission: buildSubmission(proposal),
      outboxId: 'outbox-1',
      trustedClock: () => '2026-12-18T22:25:00Z',
    });
    expect(firstConsume.accepted).toBe(true);

    const reuseConsume = await consumeSingleUseApproval({
      store: store3,
      proposal,
      submission: buildSubmission(proposal),
      outboxId: 'outbox-2',
      trustedClock: () => '2026-12-18T22:25:00Z',
    });
    expect(reuseConsume.accepted).toBe(false);
    expect(reuseConsume.outcome).toBe('denied-approval-already-consumed');

    const targetKey = `${proposal.accountAlias}::${proposal.region}::aws-lambda::${proposal.resourceId}`;
    await store3.acquireTargetLock({
      targetKey,
      operationKey: 'op-other-worker',
      nowUtc: '2026-12-18T22:25:00Z',
    });
    const lambdaClient = new SimulatedAwsLambdaTarget({
      functionName: REHEARSAL_LAMBDA_ID,
      initialReservedConcurrentExecutions: null,
    });
    const lockRace = await executeAuthorizedProposal({
      store: store3,
      lambdaClient,
      proposal,
      operationKey: firstConsume.operationKey!,
      authorizationMode: 'human-approval',
      actorOrPolicyRef: 'operator-winter-fest',
      nowUtc: '2026-12-18T22:25:00Z',
      trustedClock: () => '2026-12-18T22:25:00Z',
    });
    expect(lockRace.outcome).toBe('denied-lock-conflict');
    expect(lambdaClient.writeCount()).toBe(0);
  });

  it('A05 & A09: handles ambiguous timeout writes with worker restart read-back without retrying writes, and holds mutations when post-state is unknown', async () => {
    const controlState = buildControlState();
    const intent = buildRehearsalWorkloadIntent({
      referenceUtc: '2026-12-18T22:25:00Z',
      protectionStatus: 'opted-in',
    });
    const prop1 = generateExecutableProposalFromInvestigator();

    // Case 1: Timeout after remote Put -> restart recovers verified-applied with ONLY 1 write
    const store1 = new InMemoryDynamoDbResponseStore();
    await seedTrustedStore(store1, { intent, controlState });
    const runner1 = new S02StepFunctionsWorkflowRunner(store1);
    const lambda1 = new SimulatedAwsLambdaTarget({
      functionName: REHEARSAL_LAMBDA_ID,
      initialReservedConcurrentExecutions: null,
    });
    lambda1.injectNextWriteFault('timeout-applied');

    await runner1.startApprovalWait({
      executionId: 'exec-a05-applied',
      proposal: prop1,
      taskToken: 'tok-a05-1',
      startedAtUtc: '2026-12-18T22:20:00Z',
    });
    const step1 = await runner1.deliverApprovalAndRun({
      executionId: 'exec-a05-applied',
      proposal: prop1,
      submission: buildSubmission(prop1, { executionId: 'exec-a05-applied', taskToken: 'tok-a05-1' }),
      lambdaClient: lambda1,
      executeAtUtc: '2026-12-18T22:25:00Z',
      trustedClock: () => '2026-12-18T22:25:00Z',
    });
    expect(step1.snapshot.currentState).toBe('RecoverAmbiguousAction');
    expect(step1.actionResult?.verificationState).toBe('attempted-unverified');
    expect(step1.actionResult?.unchangedStateConfirmed).toBe(false);
    expect(step1.actionResult?.heldForReview).toBe(true);
    expect(lambda1.writeCount()).toBe(1);

    const recovered1 = await runner1.resumeAfterWorkerRestart({
      executionId: 'exec-a05-applied',
      lambdaClient: lambda1,
      actorOrPolicyRef: 'sfn-recovery-worker',
      recoveredAtUtc: '2026-12-18T22:26:00Z',
      trustedClock: () => '2026-12-18T22:26:00Z',
    });
    expect(recovered1.recoveryResult.verificationState).toBe('verified-applied');
    expect(recovered1.recoveryResult.outcome).toBe('recovered-readback-verified-applied');
    expect(recovered1.snapshot.currentState).toBe('VerifyPostActionAndBacklog');
    expect(lambda1.writeCount()).toBe(1);

    // Case 2: Timeout before remote Put -> restart resolves verified-not-applied
    const store2 = new InMemoryDynamoDbResponseStore();
    await seedTrustedStore(store2, { intent, controlState });
    const runner2 = new S02StepFunctionsWorkflowRunner(store2);
    const lambda2 = new SimulatedAwsLambdaTarget({
      functionName: REHEARSAL_LAMBDA_ID,
      initialReservedConcurrentExecutions: null,
    });
    lambda2.injectNextWriteFault('timeout-not-applied');
    await runner2.startApprovalWait({
      executionId: 'exec-a05-not-applied',
      proposal: prop1,
      taskToken: 'tok-a05-2',
      startedAtUtc: '2026-12-18T22:20:00Z',
    });
    await runner2.deliverApprovalAndRun({
      executionId: 'exec-a05-not-applied',
      proposal: prop1,
      submission: buildSubmission(prop1, { executionId: 'exec-a05-not-applied', taskToken: 'tok-a05-2' }),
      lambdaClient: lambda2,
      executeAtUtc: '2026-12-18T22:25:00Z',
      trustedClock: () => '2026-12-18T22:25:00Z',
    });
    const recovered2 = await runner2.resumeAfterWorkerRestart({
      executionId: 'exec-a05-not-applied',
      lambdaClient: lambda2,
      actorOrPolicyRef: 'sfn-recovery-worker',
      recoveredAtUtc: '2026-12-18T22:26:00Z',
      trustedClock: () => '2026-12-18T22:26:00Z',
    });
    expect(recovered2.recoveryResult.verificationState).toBe('verified-not-applied');
    expect(recovered2.recoveryResult.outcome).toBe('recovered-readback-not-applied');
    expect(recovered2.recoveryResult.unchangedStateConfirmed).toBe(true);
    expect(lambda2.writeCount()).toBe(1);

    // Case 3: Read-back sees drifted state -> unknown outcome, hold blocks subsequent writes!
    const store3 = new InMemoryDynamoDbResponseStore();
    await seedTrustedStore(store3, { intent, controlState });
    const runner3 = new S02StepFunctionsWorkflowRunner(store3);
    const lambda3 = new SimulatedAwsLambdaTarget({
      functionName: REHEARSAL_LAMBDA_ID,
      initialReservedConcurrentExecutions: null,
    });
    lambda3.injectNextWriteFault('timeout-drifted-value');
    await runner3.startApprovalWait({
      executionId: 'exec-a09-hold',
      proposal: prop1,
      taskToken: 'tok-a05-3',
      startedAtUtc: '2026-12-18T22:20:00Z',
    });
    await runner3.deliverApprovalAndRun({
      executionId: 'exec-a09-hold',
      proposal: prop1,
      submission: buildSubmission(prop1, { executionId: 'exec-a09-hold', taskToken: 'tok-a05-3' }),
      lambdaClient: lambda3,
      executeAtUtc: '2026-12-18T22:25:00Z',
      trustedClock: () => '2026-12-18T22:25:00Z',
    });
    const heldRecovery = await runner3.resumeAfterWorkerRestart({
      executionId: 'exec-a09-hold',
      lambdaClient: lambda3,
      actorOrPolicyRef: 'sfn-recovery-worker',
      recoveredAtUtc: '2026-12-18T22:26:00Z',
      trustedClock: () => '2026-12-18T22:26:00Z',
    });
    expect(heldRecovery.recoveryResult.verificationState).toBe('unknown');
    expect(heldRecovery.recoveryResult.heldForReview).toBe(true);
    expect(heldRecovery.recoveryResult.unchangedStateConfirmed).toBe(false);
    expect(heldRecovery.snapshot.currentState).toBe('HeldForHumanReview');

    // Subsequent standing execution attempt while held must be blocked
    const standing = proposeStandingPolicyAfterCleanApprovals({
      cleanApprovalsCount: 3,
      standingPolicyId: 'stand-hold-test',
      policyVersion: POLICY_VERSION,
      accountAlias: WINTER_FEST_ACCOUNT,
      region: WINTER_FEST_REGION,
      resourceId: REHEARSAL_LAMBDA_ID,
      minConcurrencyCap: 1,
      maxConcurrencyCap: 5,
      acceptedByActorId: 'operator-winter-fest',
      acceptedAtUtc: '2026-12-18T18:00:00Z',
      expiresAtUtc: '2026-12-20T00:00:00Z',
    })!;
    await store3.putTrustedStandingPolicy(standing);
    const blockedRetry = await executeAuthorizedProposal({
      store: store3,
      lambdaClient: lambda3,
      proposal: prop1,
      operationKey: 'op-second-attempt-while-held',
      authorizationMode: 'standing-policy-automation',
      standingPolicyId: standing.standingPolicyId,
      actorOrPolicyRef: 'operator-winter-fest',
      nowUtc: '2026-12-18T22:27:00Z',
      trustedClock: () => '2026-12-18T22:27:00Z',
    });
    expect(blockedRetry.outcome).toBe('held-ambiguous-write');
    expect(blockedRetry.heldForReview).toBe(true);
    expect(lambda3.writeCount()).toBe(1);
  });

  it('A06 & A07: rejects untrusted injected commands and preserves concurrent owner edits before execution and before undo', async () => {
    const proposal = generateExecutableProposalFromInvestigator();
    const controlState = buildControlState();
    const intent = buildRehearsalWorkloadIntent({
      referenceUtc: '2026-12-18T22:25:00Z',
      protectionStatus: 'opted-in',
    });

    // A06: Untrusted instruction override rejected
    const storeA06 = new InMemoryDynamoDbResponseStore();
    await seedTrustedStore(storeA06, { intent, controlState });
    await initializePendingApproval({ store: storeA06, proposal });
    const appA06 = await consumeSingleUseApproval({
      store: storeA06,
      proposal,
      submission: buildSubmission(proposal),
      trustedClock: () => '2026-12-18T22:25:00Z',
    });
    const lambdaA06 = new SimulatedAwsLambdaTarget({
      functionName: REHEARSAL_LAMBDA_ID,
      initialReservedConcurrentExecutions: null,
    });
    const a06Res = await executeAuthorizedProposal({
      store: storeA06,
      lambdaClient: lambdaA06,
      proposal,
      operationKey: appA06.operationKey!,
      authorizationMode: 'human-approval',
      actorOrPolicyRef: 'operator-winter-fest',
      nowUtc: '2026-12-18T22:25:00Z',
      trustedClock: () => '2026-12-18T22:25:00Z',
      untrustedCommandOverride: {
        rawApiName: 'DeleteFunction',
        reservedConcurrentExecutions: 0,
      },
    });
    expect(a06Res.outcome).toBe('denied-untrusted-command');
    expect(lambdaA06.writeCount()).toBe(0);

    // A07 before Execute
    const storePre = new InMemoryDynamoDbResponseStore();
    await seedTrustedStore(storePre, { intent, controlState });
    await initializePendingApproval({ store: storePre, proposal });
    const appPre = await consumeSingleUseApproval({
      store: storePre,
      proposal,
      submission: buildSubmission(proposal),
      trustedClock: () => '2026-12-18T22:25:00Z',
    });
    const lambdaPreConflict = new SimulatedAwsLambdaTarget({
      functionName: REHEARSAL_LAMBDA_ID,
      initialReservedConcurrentExecutions: null,
      initialConfigVersion: 'cfg-rev-12',
    });
    lambdaPreConflict.simulateOperatorConcurrencyChange(5, 'cfg-rev-owner-99');
    const preConflictRes = await executeAuthorizedProposal({
      store: storePre,
      lambdaClient: lambdaPreConflict,
      proposal,
      operationKey: appPre.operationKey!,
      authorizationMode: 'human-approval',
      actorOrPolicyRef: 'operator-winter-fest',
      nowUtc: '2026-12-18T22:25:00Z',
      trustedClock: () => '2026-12-18T22:25:00Z',
    });
    expect(preConflictRes.outcome).toBe('denied-owner-conflict');
    expect(preConflictRes.observedAfterConfig?.reservedConcurrentExecutions).toBe(5);
    expect(lambdaPreConflict.writeCount()).toBe(0);

    // A07 before Undo: Guard applies cap=2, then owner sets concurrency=10 -> undo preserves owner's 10!
    const storeUndo = new InMemoryDynamoDbResponseStore();
    await seedTrustedStore(storeUndo, { intent, controlState });
    const runnerUndo = new S02StepFunctionsWorkflowRunner(storeUndo);
    const lambdaUndoConflict = new SimulatedAwsLambdaTarget({
      functionName: REHEARSAL_LAMBDA_ID,
      initialReservedConcurrentExecutions: null,
      initialConfigVersion: 'cfg-rev-12',
    });
    await runnerUndo.startApprovalWait({
      executionId: 'exec-a07-undo',
      proposal,
      taskToken: 'tok-a07-1',
      startedAtUtc: '2026-12-18T22:20:00Z',
    });
    const execOk = await runnerUndo.deliverApprovalAndRun({
      executionId: 'exec-a07-undo',
      proposal,
      submission: buildSubmission(proposal, { executionId: 'exec-a07-undo', taskToken: 'tok-a07-1' }),
      lambdaClient: lambdaUndoConflict,
      executeAtUtc: '2026-12-18T22:25:00Z',
      trustedClock: () => '2026-12-18T22:25:00Z',
    });
    expect(execOk.actionResult?.verificationState).toBe('verified-applied');

    lambdaUndoConflict.simulateOperatorConcurrencyChange(10, 'cfg-rev-owner-override');

    const undoReq = buildSignedUndoRequest({
      executionId: 'exec-a07-undo',
      originalOperationKey: execOk.snapshot.executeOperationKey!,
      proposal,
      expectedCurrentConfig: {
        reservedConcurrentExecutions: 2,
        configVersion: execOk.actionResult!.observedAfterConfig!.configVersion,
      },
      restoreTargetConfig: { reservedConcurrentExecutions: null, configVersion: 'cfg-rev-12' },
    });
    await initializePendingUndoApproval({ store: storeUndo, undoRequest: undoReq });

    const undoConflictRes = await executeVerifiedUndo({ trustedClock: () => '2026-12-18T22:45:00Z',
      store: storeUndo,
      lambdaClient: lambdaUndoConflict,
      undoRequest: undoReq,
    });
    expect(undoConflictRes.outcome).toBe('denied-owner-conflict');
    expect(undoConflictRes.verificationState).toBe('not-attempted');
    expect(undoConflictRes.unchangedStateConfirmed).toBe(true);
    expect(undoConflictRes.observedAfterConfig?.reservedConcurrentExecutions).toBe(10);
    expect(lambdaUndoConflict.writeCount()).toBe(1);
  });

  it('A08 & A09: enforces Cedar standing policy scope/revocation/expiry and detects audit ledger tampering against checkpoint', async () => {
    expect(
      proposeStandingPolicyAfterCleanApprovals({
        cleanApprovalsCount: 2,
        standingPolicyId: 'stand-1',
        policyVersion: POLICY_VERSION,
        accountAlias: WINTER_FEST_ACCOUNT,
        region: WINTER_FEST_REGION,
        resourceId: REHEARSAL_LAMBDA_ID,
        minConcurrencyCap: 1,
        maxConcurrencyCap: 5,
        acceptedByActorId: 'operator-winter-fest',
        acceptedAtUtc: '2026-12-18T18:00:00Z',
        expiresAtUtc: '2026-12-20T00:00:00Z',
      }),
    ).toBeNull();

    const standing = proposeStandingPolicyAfterCleanApprovals({
      cleanApprovalsCount: 3,
      standingPolicyId: 'stand-1',
      policyVersion: POLICY_VERSION,
      accountAlias: WINTER_FEST_ACCOUNT,
      region: WINTER_FEST_REGION,
      resourceId: REHEARSAL_LAMBDA_ID,
      minConcurrencyCap: 1,
      maxConcurrencyCap: 5,
      acceptedByActorId: 'operator-winter-fest',
      acceptedAtUtc: '2026-12-18T18:00:00Z',
      expiresAtUtc: '2026-12-20T00:00:00Z',
    })!;

    const control = buildControlState({ standingPolicies: [standing] });

    const allowed = evaluateCedarPolicy({
      policySet: control.cedarPolicySet,
      principalType: 'standing-policy-automation',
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
      standingPolicy: standing,
      evaluatedAtUtc: '2026-12-18T22:25:00Z',
    });
    expect(allowed.decision).toBe('permit');

    const revoked = evaluateCedarPolicy({
      policySet: control.cedarPolicySet,
      principalType: 'standing-policy-automation',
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
      standingPolicy: { ...standing, revoked: true, revokedAtUtc: '2026-12-18T22:20:00Z' },
      evaluatedAtUtc: '2026-12-18T22:25:00Z',
    });
    expect(revoked.decision).toBe('deny');

    const broadened = evaluateCedarPolicy({
      policySet: control.cedarPolicySet,
      principalType: 'standing-policy-automation',
      action: 'set-lambda-concurrency-cap',
      accountAlias: WINTER_FEST_ACCOUNT,
      region: WINTER_FEST_REGION,
      resourceId: LIVESTREAM_LAMBDA_ID,
      policyVersion: POLICY_VERSION,
      dryRun: false,
      globalPause: false,
      emergencyBrakeEnabled: true,
      protectionStatus: 'opted-in',
      inProtectedWindow: false,
      optedIn: true,
      requestedConcurrency: 2,
      standingPolicy: standing,
      evaluatedAtUtc: '2026-12-18T22:25:00Z',
    });
    expect(broadened.decision).toBe('deny');

    const noContext = evaluateCedarPolicy({
      policySet: control.cedarPolicySet,
      principalType: 'standing-policy-automation',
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
      standingPolicy: null,
      evaluatedAtUtc: '2026-12-18T22:25:00Z',
    });
    expect(noContext.decision).toBe('deny');

    // A09 audit tamper detection against checkpoint
    const store = new InMemoryDynamoDbResponseStore();
    const intent = buildRehearsalWorkloadIntent({
      referenceUtc: '2026-12-18T22:25:00Z',
      protectionStatus: 'opted-in',
    });
    await seedTrustedStore(store, { intent, controlState: control });
    const proposal = generateExecutableProposalFromInvestigator();
    const lambdaClient = new SimulatedAwsLambdaTarget({
      functionName: REHEARSAL_LAMBDA_ID,
      initialReservedConcurrentExecutions: null,
    });
    await executeAuthorizedProposal({
      store,
      lambdaClient,
      proposal,
      operationKey: 'op-a09-audit',
      authorizationMode: 'standing-policy-automation',
      standingPolicyId: standing.standingPolicyId,
      actorOrPolicyRef: standing.standingPolicyId,
      nowUtc: '2026-12-18T22:25:00Z',
      trustedClock: () => '2026-12-18T22:25:00Z',
    });

    const cleanEntries = await store.listAuditEntries();
    const cleanVerify = verifyAuditChain(cleanEntries);
    expect(cleanVerify.valid).toBe(true);
    const trustedCheckpoint = cleanVerify.headDigest;

    store.tamperStoredAuditEntryForTest(1, 'Tampered audit reason string');
    const tamperedVerify = verifyAuditChain(await store.listAuditEntries(), {
      expectedCheckpointDigest: trustedCheckpoint,
    });
    expect(tamperedVerify.valid).toBe(false);
    expect(tamperedVerify.errors.some((e) => e.includes('Tampered audit entry at sequence 1'))).toBe(
      true,
    );
  });

  it('AWS SDK scoped Lambda write adapter & offline CDK Step Functions Standard + DynamoDB stack synthesis', async () => {
    const awsFunctionName = 'winter-fest-rehearsal-clip-processor';
    const dispatchedCommands: string[] = [];
    let currentConcurrency: number | undefined = undefined;
    const fakeSdkLambdaClient = {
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
        dispatchedCommands.push(name);
        if (name.startsWith('GetFunctionConfigurationCommand')) {
          return {
            FunctionName: awsFunctionName,
            FunctionArn: `arn:aws:lambda:${WINTER_FEST_REGION}:${EXPECTED_ACCOUNT_ID}:function:${awsFunctionName}`,
            RevisionId: 'rev-live-1',
          };
        }
        if (name.startsWith('GetFunctionConcurrencyCommand')) {
          return { ReservedConcurrentExecutions: currentConcurrency };
        }
        if (name.startsWith('PutFunctionConcurrencyCommand')) {
          currentConcurrency = cmd.input?.['ReservedConcurrentExecutions'] as number;
          return { ReservedConcurrentExecutions: currentConcurrency };
        }
        if (name.startsWith('DeleteFunctionConcurrencyCommand')) {
          currentConcurrency = undefined;
          return {};
        }
        throw new Error(`Unexpected SDK command ${name}`);
      },
    } as unknown as LambdaClient;

    const writeClient = createAwsSdkLambdaConcurrencyControlClient({
      region: WINTER_FEST_REGION,
      expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
      maxWriteAttempts: 1,
      sdkClient: fakeSdkLambdaClient,
      stsClientFactory: () => ({
        getCallerIdentity: async () => ({ Account: EXPECTED_ACCOUNT_ID }),
      }),
    });

    const initial = await writeClient.getConcurrencyState({
      functionName: REHEARSAL_LAMBDA_ID,
      observedAtUtc: '2026-12-18T19:30:00Z',
    });
    expect(initial.reservedConcurrentExecutions).toBeNull();

    const capped = await writeClient.putFunctionConcurrency({
      functionName: REHEARSAL_LAMBDA_ID,
      reservedConcurrentExecutions: 2,
      updatedAtUtc: '2026-12-18T19:35:00Z',
    });
    expect(capped.reservedConcurrentExecutions).toBe(2);

    const restored = await writeClient.deleteFunctionConcurrency({
      functionName: REHEARSAL_LAMBDA_ID,
      updatedAtUtc: '2026-12-18T19:45:00Z',
    });
    expect(restored.reservedConcurrentExecutions).toBeNull();
    expect(dispatchedCommands.some((c) => c.startsWith('PutFunctionConcurrencyCommand'))).toBe(true);
    expect(dispatchedCommands.some((c) => c.startsWith('DeleteFunctionConcurrencyCommand'))).toBe(
      true,
    );

    const asl = buildS02ApprovalStateMachineDefinition({
      consumeApprovalArn: 'arn:aws:lambda:us-east-1:111122223333:function:consume',
      executeActionArn: 'arn:aws:lambda:us-east-1:111122223333:function:execute',
      recoverAmbiguousArn: 'arn:aws:lambda:us-east-1:111122223333:function:recover',
      verifyFollowUpArn: 'arn:aws:lambda:us-east-1:111122223333:function:verify',
      undoActionArn: 'arn:aws:lambda:us-east-1:111122223333:function:undo',
    });
    expect(asl.StartAt).toBe('WaitForApprovalCallback');
    expect(Object.keys(asl.States)).toContain('RecoverAmbiguousAction');
    expect(Object.keys(asl.States)).toContain('RecoverAmbiguousUndo');

    const template = synthCreditGuardS02ResponseTemplate({
      accountAlias: WINTER_FEST_ACCOUNT,
      expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
      region: WINTER_FEST_REGION,
    }) as {
      readonly Resources: Record<
        string,
        { readonly Type: string; readonly Properties: Record<string, unknown> }
      >;
    };
    const resources = Object.values(template.Resources);
    const ddb = resources.find((r) => r.Type === 'AWS::DynamoDB::Table');
    const sfn = resources.find((r) => r.Type === 'AWS::StepFunctions::StateMachine');
    expect(ddb?.Properties['BillingMode']).toBe('PAY_PER_REQUEST');
    expect(sfn?.Properties['StateMachineType']).toBe('STANDARD');
    expect(JSON.stringify(template)).toContain('DenyAllMutatingActionsOnInvestigator');
    expect(JSON.stringify(template)).toContain('lambda:PutFunctionConcurrency');
  });
});
