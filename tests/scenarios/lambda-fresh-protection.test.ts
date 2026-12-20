import { describe, expect, it } from 'vitest';
import {
  canonicalizeUndoForDigest,
  SCHEMA_VERSION_V1,
  type ApprovalSubmission,
  type Proposal,
  type ResponseControlState,
  type UndoRequest,
} from '@credit-guard/contracts';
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
  S02StepFunctionsWorkflowRunner,
  SimulatedAwsLambdaTarget,
  buildDefaultCedarPolicySet,
  checkLiveTagProtection,
  initializePendingUndoApproval,
  sha256Hex,
} from '@credit-guard/response';
import { synthCreditGuardS02ResponseTemplate } from '../../infra/src/index.js';

// Codex review (Dec 20): the Lambda executor must honor protection tags added after setup.
// Live tags can only narrow what setup recorded; a failed tag read refuses (fail closed).

const EXPECTED_ACCOUNT_ID = '111122223333';
const POLICY_VERSION = 'cedar-v1.0.0-ask-default';
const TIME = '2026-12-18T22:25:00Z';

function controlState(): ResponseControlState {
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
  };
}

function proposal(): Proposal {
  const referenceUtc = '2026-12-18T22:16:00Z';
  const intent = buildRehearsalWorkloadIntent({ referenceUtc, protectionStatus: 'opted-in', resourceId: REHEARSAL_LAMBDA_ID });
  const evaluated = evaluateLambdaSpikeScenario({
    observations: buildSpikeObservations({ prefix: 'fresh-tags', resourceId: REHEARSAL_LAMBDA_ID, baseHourUtc: '2026-12-18T22:00:00Z' }),
    catalog: PRICE_CATALOG_V1,
    intent,
    referenceUtc,
    horizonHours: 12,
    dryRun: false,
  });
  if (!evaluated.proposal) throw new Error('expected an eligible proposal');
  return evaluated.proposal;
}

function actor(): ApprovalSubmission['actor'] {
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

async function approvedRun(tags: Record<string, string> | 'unreadable') {
  const store = new InMemoryDynamoDbResponseStore();
  const p = proposal();
  await store.putTrustedWorkloadIntent(buildRehearsalWorkloadIntent({ referenceUtc: TIME, protectionStatus: 'opted-in' }));
  await store.putTrustedControlState(controlState());
  await store.putTrustedActorIdentity(actor());
  const runner = new S02StepFunctionsWorkflowRunner(store);
  const lambda = new SimulatedAwsLambdaTarget({ functionName: p.resourceId, initialReservedConcurrentExecutions: null });
  if (tags === 'unreadable') lambda.injectTagReadFailure(true);
  else lambda.setLiveTags(tags);
  const executionId = 'exec-fresh-tags';
  await runner.startApprovalWait({ executionId, proposal: p, taskToken: 'tok-fresh-tags', startedAtUtc: '2026-12-18T22:20:00Z' });
  const submission: ApprovalSubmission = {
    schemaVersion: SCHEMA_VERSION_V1,
    executionId,
    taskToken: 'tok-fresh-tags',
    proposalId: p.proposalId,
    proposalDigest: p.proposalDigest,
    accountAlias: p.accountAlias,
    region: p.region,
    resourceId: p.resourceId,
    service: 'aws-lambda',
    action: p.action,
    decision: 'approve',
    actor: actor(),
    decidedAtUtc: TIME,
  };
  const res = await runner.deliverApprovalAndRun({
    executionId, proposal: p, lambdaClient: lambda, submission, executeAtUtc: TIME, trustedClock: () => TIME,
  });
  return { store, runner, lambda, proposal: p, executionId, res };
}

describe('Lambda fresh protection tags (A01, Codex P1-7)', () => {
  it('refuses the pause with zero writes when credit-guard:protected=true was added after setup', async () => {
    const { lambda, res } = await approvedRun({ 'credit-guard:protected': 'true' });
    expect(res.actionResult?.outcome).toBe('denied-protected');
    expect(res.actionResult?.reason).toContain('credit-guard:protected=true');
    expect(lambda.writeCount()).toBe(0);
    expect(lambda.currentStateSnapshot(TIME).reservedConcurrentExecutions).toBeNull();
  });

  it('refuses when the owner revoked opt-in with credit-guard:opt-in=false', async () => {
    const { lambda, res } = await approvedRun({ 'credit-guard:opt-in': 'false' });
    expect(res.actionResult?.outcome).toBe('denied-protected');
    expect(res.actionResult?.reason).toContain('credit-guard:opt-in=false');
    expect(lambda.writeCount()).toBe(0);
  });

  it('fails closed when the live tags cannot be read', async () => {
    const { lambda, res } = await approvedRun('unreadable');
    expect(res.actionResult?.outcome).toBe('denied-protected');
    expect(res.actionResult?.reason).toContain('failing closed');
    expect(lambda.writeCount()).toBe(0);
  });

  it('proceeds when tags are unchanged, then refuses Undo once the function is tagged protected', async () => {
    const { store, runner, lambda, proposal: p, executionId, res } = await approvedRun({ team: 'clips', 'credit-guard:opt-in': 'true' });
    expect(res.actionResult?.verificationState).toBe('verified-applied');
    expect(lambda.writeCount()).toBe(1);
    const paused = lambda.currentStateSnapshot('2026-12-18T22:40:00Z');

    lambda.setLiveTags({ team: 'clips', 'credit-guard:opt-in': 'true', 'credit-guard:protected': 'TRUE' });
    const fields = {
      undoProposalId: 'undo-fresh-tags-1',
      executionId,
      originalOperationKey: res.snapshot.executeOperationKey!,
      originalProposalId: p.proposalId,
      originalProposalDigest: p.proposalDigest,
      accountAlias: p.accountAlias,
      region: p.region,
      resourceId: p.resourceId,
      service: 'aws-lambda' as const,
      action: 'undo-lambda-concurrency-cap' as const,
      dryRun: false,
      expectedCurrentConfig: { reservedConcurrentExecutions: paused.reservedConcurrentExecutions, configVersion: paused.configVersion },
      restoreTargetConfig: { reservedConcurrentExecutions: null, configVersion: 'cfg-rev-12' },
      policyVersion: p.policyVersion,
      expiresAtUtc: '2026-12-19T00:00:00Z',
    };
    const undoRequest: UndoRequest = {
      schemaVersion: SCHEMA_VERSION_V1,
      ...fields,
      undoDigest: sha256Hex(canonicalizeUndoForDigest(fields)),
      actor: actor(),
      decidedAtUtc: '2026-12-18T22:45:00Z',
      reason: 'Undo after owner protected the function',
    };
    await initializePendingUndoApproval({ store, undoRequest });
    const undo = await runner.executeUndoInWorkflow({
      executionId, undoRequest, lambdaClient: lambda, trustedClock: () => '2026-12-18T22:45:00Z',
    });
    expect(undo.undoResult.outcome).toBe('denied-protected');
    expect(undo.undoResult.reason).toContain('restore the previous concurrency manually');
    expect(lambda.writeCount()).toBe(1);
    expect(lambda.currentStateSnapshot('2026-12-18T22:46:00Z').reservedConcurrentExecutions).toBe(paused.reservedConcurrentExecutions);
  });

  it('classifies tags case-insensitively and ignores unrelated tags', async () => {
    const read = (tags: Record<string, string>) => checkLiveTagProtection({ getProtectionTags: async () => tags }, 'fn');
    expect((await read({})).kind).toBe('clear');
    expect((await read({ 'credit-guard:opt-in': 'true' })).kind).toBe('clear');
    expect((await read({ 'credit-guard:protected': 'True' })).kind).toBe('protected');
    expect((await read({ 'credit-guard:protected': 'false' })).kind).toBe('clear');
    expect((await read({ 'credit-guard:opt-in': 'FALSE' })).kind).toBe('opted-out');
    // A new pause also needs the opt-in tag to still be there.
    const readForPause = (tags: Record<string, string>) =>
      checkLiveTagProtection({ getProtectionTags: async () => tags }, 'fn', { requireOptIn: true });
    expect((await readForPause({})).kind).toBe('not-opted-in');
    expect((await readForPause({ 'credit-guard:opt-in': 'yes' })).kind).toBe('not-opted-in');
    expect((await readForPause({ 'credit-guard:opt-in': 'TRUE' })).kind).toBe('clear');
    expect((await readForPause({ 'credit-guard:opt-in': 'true', 'credit-guard:protected': 'true' })).kind).toBe('protected');
  });

  it('refuses a new pause with zero writes once the owner removes the opt-in tag (Codex 15:47)', async () => {
    const { lambda, res } = await approvedRun({ team: 'clips' });
    expect(res.actionResult?.outcome).toBe('denied-protected');
    expect(res.actionResult?.reason).toContain('credit-guard:opt-in=true is no longer present');
    expect(lambda.writeCount()).toBe(0);
    expect(lambda.currentStateSnapshot(TIME).reservedConcurrentExecutions).toBeNull();
  });

  it('refuses Undo after opt-in removal and leaves the paused value intact', async () => {
    const { store, runner, lambda, proposal: p, executionId, res } = await approvedRun({ 'credit-guard:opt-in': 'true' });
    expect(lambda.writeCount()).toBe(1);
    const paused = lambda.currentStateSnapshot('2026-12-18T22:40:00Z');
    lambda.setLiveTags({});
    const fields = {
      undoProposalId: 'undo-fresh-tags-2',
      executionId,
      originalOperationKey: res.snapshot.executeOperationKey!,
      originalProposalId: p.proposalId,
      originalProposalDigest: p.proposalDigest,
      accountAlias: p.accountAlias,
      region: p.region,
      resourceId: p.resourceId,
      service: 'aws-lambda' as const,
      action: 'undo-lambda-concurrency-cap' as const,
      dryRun: false,
      expectedCurrentConfig: { reservedConcurrentExecutions: paused.reservedConcurrentExecutions, configVersion: paused.configVersion },
      restoreTargetConfig: { reservedConcurrentExecutions: null, configVersion: 'cfg-rev-12' },
      policyVersion: p.policyVersion,
      expiresAtUtc: '2026-12-19T00:00:00Z',
    };
    const undoRequest: UndoRequest = {
      schemaVersion: SCHEMA_VERSION_V1,
      ...fields,
      undoDigest: sha256Hex(canonicalizeUndoForDigest(fields)),
      actor: actor(),
      decidedAtUtc: '2026-12-18T22:45:00Z',
      reason: 'Undo after the owner removed the opt-in tag',
    };
    await initializePendingUndoApproval({ store, undoRequest });
    const undo = await runner.executeUndoInWorkflow({
      executionId, undoRequest, lambdaClient: lambda, trustedClock: () => '2026-12-18T22:45:00Z',
    });
    expect(undo.undoResult.outcome).toBe('denied-protected');
    expect(undo.undoResult.reason).toContain('restore the previous concurrency manually');
    expect(lambda.writeCount()).toBe(1);
    expect(lambda.currentStateSnapshot('2026-12-18T22:46:00Z').reservedConcurrentExecutions).toBe(paused.reservedConcurrentExecutions);
  });

  it('IAM lets the executor read tags and denies concurrency writes to protected-tagged functions', () => {
    const template = synthCreditGuardS02ResponseTemplate({ accountAlias: 'tag-pilot', expectedAwsAccountId: EXPECTED_ACCOUNT_ID, region: 'us-east-1' });
    const resources = (template['Resources'] ?? {}) as Record<string, { Type?: string; Properties?: Record<string, unknown> }>;
    const statements = Object.values(resources)
      .filter((r) => r.Type === 'AWS::IAM::Policy')
      .flatMap((r) => ((r.Properties?.['PolicyDocument'] as { Statement?: Array<Record<string, unknown>> }).Statement ?? []));
    const allow = statements.find((s) => s['Sid'] === 'ScopedLambdaConcurrencyWriteAndVerify');
    expect(allow?.['Action']).toEqual(expect.arrayContaining(['lambda:ListTags', 'lambda:PutFunctionConcurrency']));
    expect(JSON.stringify(allow?.['Resource'])).not.toContain('function:*');
    const deny = statements.find((s) => s['Sid'] === 'DenyMutatingProtectedTaggedFunctions');
    expect(deny?.['Effect']).toBe('Deny');
    expect(deny?.['Action']).toEqual(['lambda:PutFunctionConcurrency', 'lambda:DeleteFunctionConcurrency']);
    expect(
      (deny?.['Condition'] as Record<string, Record<string, string>>)['StringEqualsIgnoreCase']?.['aws:ResourceTag/credit-guard:protected'],
    ).toBe('true');
  });
});
