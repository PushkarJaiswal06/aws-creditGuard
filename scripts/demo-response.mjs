import { buildSpikeObservations, buildRehearsalWorkloadIntent, evaluateLambdaSpikeScenario, PRICE_CATALOG_V1, REHEARSAL_LAMBDA_ID, runLocalReplay } from '@credit-guard/estimator';
import { SCHEMA_VERSION_V1, canonicalizeUndoForDigest } from '@credit-guard/contracts';
import { InMemoryDynamoDbResponseStore, SimulatedAwsLambdaTarget, S02StepFunctionsWorkflowRunner, buildDefaultCedarPolicySet, initializePendingUndoApproval, sha256Hex, verifyAuditChain } from '@credit-guard/response';
import { investigateIncident } from '../services/investigator/dist/index.js';

// The entire response demo is synthetic. It constructs no AWS SDK clients.
const referenceUtc = '2026-12-18T22:16:00Z';
const approvedAt = '2026-12-18T22:25:00Z';
const undoAt = '2026-12-18T22:45:00Z';
const fixture = runLocalReplay();
const intent = buildRehearsalWorkloadIntent({ referenceUtc, protectionStatus: 'opted-in' });
const observation = buildSpikeObservations({
  prefix: 'integrated-response-demo', resourceId: REHEARSAL_LAMBDA_ID, baseHourUtc: '2026-12-18T22:00:00Z',
});
const assessment = evaluateLambdaSpikeScenario({
  observations: observation, catalog: PRICE_CATALOG_V1, intent, referenceUtc, horizonHours: 12,
  dryRun: false, // A separate executable fixture proposal after the simulated operator enables it.
});
const proposal = assessment.proposal;
if (!proposal || assessment.incident.status !== 'awaiting-approval') throw new Error('Expected rehearsal proposal');
const investigation = await investigateIncident({ ...assessment, referenceUtc });
if (investigation.decision !== 'review-existing-proposal' || investigation.proposalId !== proposal.proposalId) {
  throw new Error('Expected eligible investigator decision');
}
const scope = { accountAlias: proposal.accountAlias, region: proposal.region, resourceId: proposal.resourceId };
const actor = {
  actorId: 'fixture-operator', actorType: 'human-operator', accountAlias: scope.accountAlias, expectedAwsAccountId: '111122223333',
  roles: ['credit-guard:approver', 'credit-guard:undo-operator'],
  authenticatedAtUtc: '2026-12-18T22:00:00Z', sessionExpiresAtUtc: '2026-12-19T02:00:00Z', mfaVerified: true,
};
const store = new InMemoryDynamoDbResponseStore();
await store.putTrustedActorIdentity(actor);
await store.putTrustedWorkloadIntent(intent);
await store.putTrustedControlState({
  schemaVersion: SCHEMA_VERSION_V1, ...scope, expectedAwsAccountId: actor.expectedAwsAccountId, protectionStatus: 'opted-in',
  globalPause: false, dryRun: false, emergencyBrakeEnabled: true, policyVersion: proposal.policyVersion, standingPolicies: [],
  cedarPolicySet: buildDefaultCedarPolicySet({ ...scope, policyVersion: proposal.policyVersion, maxConcurrencyCap: 10 }),
  updatedAtUtc: '2026-12-18T22:20:00Z',
});
const lambdaClient = new SimulatedAwsLambdaTarget({
  functionName: scope.resourceId, initialReservedConcurrentExecutions: proposal.observedPreState.reservedConcurrentExecutions,
  initialConfigVersion: proposal.observedPreState.configVersion,
});
const runner = new S02StepFunctionsWorkflowRunner(store);
const executionId = 'demo-rehearsal-response';
const taskToken = 'offline-demo-callback';
const pending = await runner.startApprovalWait({ executionId, proposal, taskToken, startedAtUtc: '2026-12-18T22:20:00Z' });
const executed = await runner.deliverApprovalAndRun({
  executionId, proposal, lambdaClient, executeAtUtc: approvedAt, trustedClock: () => approvedAt,
  submission: { schemaVersion: SCHEMA_VERSION_V1, executionId, proposalId: proposal.proposalId,
    proposalDigest: proposal.proposalDigest, ...scope, service: 'aws-lambda', action: proposal.action,
    decision: 'approve', actor, decidedAtUtc: approvedAt, taskToken },
});
if (executed.actionResult?.verificationState !== 'verified-applied') throw new Error('Simulated cap was not verified');
const capVerified = await runner.runFollowUpVerification({
  executionId, lambdaClient,
  preActionTelemetry: { ...scope, observedAtUtc: '2026-12-18T22:15:00Z', windowEndUtc: '2026-12-18T22:15:00Z',
    intervalDurationSeconds: 300, maxAgeSeconds: 1800, coverageStatus: 'complete', hourlyBurnUsd: 30.12 },
  postActionTelemetry: { ...scope, observedAtUtc: '2026-12-18T22:30:00Z', windowEndUtc: '2026-12-18T22:30:00Z',
    intervalDurationSeconds: 300, maxAgeSeconds: 300, coverageStatus: 'complete', hourlyBurnUsd: 0.18 },
  queueSnapshot: { ...scope, queuedItems: 220, oldestItemAgeSeconds: 185, backlogTrend: 'growing', observedAtUtc: '2026-12-18T22:30:00Z', maxAgeSeconds: 300 },
  verifiedAtUtc: '2026-12-18T22:30:00Z', trustedClock: () => '2026-12-18T22:30:00Z', actorOrPolicyRef: 'fixture-verifier',
});
if (capVerified.verification.incidentOutcomeStatus !== 'open-backlog-growing') throw new Error('Expected open backlog warning');
const originalOperation = await store.getOperation(executed.snapshot.executeOperationKey);
const configExpectation = ({ reservedConcurrentExecutions, configVersion }) => ({ reservedConcurrentExecutions, configVersion });
const undoFields = {
  undoProposalId: 'demo-explicit-undo', executionId, originalOperationKey: originalOperation.operationKey,
  originalProposalId: proposal.proposalId, originalProposalDigest: proposal.proposalDigest, ...scope,
  service: 'aws-lambda', action: 'undo-lambda-concurrency-cap', dryRun: false,
  expectedCurrentConfig: configExpectation(originalOperation.afterConfig),
  restoreTargetConfig: configExpectation(originalOperation.beforeConfig),
  policyVersion: proposal.policyVersion, expiresAtUtc: '2026-12-19T00:00:00Z',
};
const undoRequest = { schemaVersion: SCHEMA_VERSION_V1, ...undoFields, undoDigest: sha256Hex(canonicalizeUndoForDigest(undoFields)),
  actor, decidedAtUtc: undoAt, reason: 'Fixture operator authorizes restoration after reviewing backlog' };
await initializePendingUndoApproval({ store, undoRequest });
const undo = await runner.executeUndoInWorkflow({ executionId, undoRequest, lambdaClient, trustedClock: () => undoAt });
if (undo.undoResult.verificationState !== 'verified-applied') throw new Error('Fixture undo failed');
const completion = await runner.runPostUndoVerification({
  executionId, lambdaClient,
  queueSnapshot: { ...scope, queuedItems: 12, oldestItemAgeSeconds: 18, backlogTrend: 'draining', observedAtUtc: '2026-12-18T22:47:00Z', maxAgeSeconds: 300 },
  postUndoTelemetry: { ...scope, observedAtUtc: '2026-12-18T22:47:30Z', windowEndUtc: '2026-12-18T22:47:30Z',
    intervalDurationSeconds: 120, maxAgeSeconds: 300, coverageStatus: 'complete', hourlyBurnUsd: 0.25 },
  verifiedAtUtc: '2026-12-18T22:48:00Z', trustedClock: () => '2026-12-18T22:48:00Z', actorOrPolicyRef: 'fixture-verifier',
});
const audit = verifyAuditChain(await store.listAuditEntries());
if (!audit.valid || completion.snapshot.currentState !== 'Completed' || lambdaClient.writeCount() !== 2) throw new Error('Fixture response incomplete');
console.log(JSON.stringify({
  synthetic: true, modelInvoked: false, scenario: 'S02 rehearsal',
  protectedLive: fixture.run1ProtectedLive.incident.status,
  freeRunway: fixture.freeRunwayDepletionEarlier.freeRunway,
  paidCashExposure: fixture.paidZeroCreditBaseline.paidExposure.projectedNetCashExposureUsd,
  investigation, approval: pending.currentState,
  cap: { state: executed.snapshot.currentState, configuration: executed.actionResult.observedAfterConfig.reservedConcurrentExecutions },
  followUp: capVerified.verification,
  undo: { state: undo.snapshot.currentState, restoredConcurrency: undo.undoResult.observedAfterConfig.reservedConcurrentExecutions },
  finalState: completion.snapshot.currentState, workloadHealthy: completion.verification.workloadHealthy,
  simulatedWrites: lambdaClient.writeCount(), auditValid: audit.valid,
}, null, 2));

