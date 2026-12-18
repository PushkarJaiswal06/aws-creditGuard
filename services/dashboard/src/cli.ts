import { createHash, createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import {
  SCHEMA_VERSION_V1,
  canonicalizeUndoForDigest,
  type ResponseControlState,
  type UndoRequest,
} from '@credit-guard/contracts';
import {
  LIVESTREAM_LAMBDA_ID,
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
  buildDefaultCedarPoliciesText,
  buildDefaultCedarPolicySet,
  createS02WorkerHandlers,
} from '@credit-guard/response';
import { createInitialDashboardState, type DashboardState } from './dashboard-model.js';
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

  const protectedAudit = fullReplay.run1ProtectedLive.a01ProtectedDenial.auditEntry;
  const protectedActionResult = fullReplay.run1ProtectedLive.a01ProtectedDenial.actionResult;
  const cedarPolicyText = buildDefaultCedarPoliciesText({
    policyVersion: 'cedar-v1.0.0-ask-default',
    accountAlias: WINTER_FEST_ACCOUNT,
    region: WINTER_FEST_REGION,
    resourceId: REHEARSAL_LAMBDA_ID,
    maxConcurrencyCap: 100,
  });

  const initialState: DashboardState = {
    ...createInitialDashboardState({
      accountAlias: WINTER_FEST_ACCOUNT,
      region: WINTER_FEST_REGION,
      issuer,
      audience,
      provenance: 'synthetic-fixture',
    }),
    executionId,
    incident: replay.incident,
    investigation: {
      source: 'deterministic',
      fallbackReason: 'model-disabled (Nova Micro regional authorization pending)',
      summary: replay.incident.explanation,
      citedEvidenceIds: replay.incident.evidenceIds,
    },
    protectedWorkloads: [
      {
        resourceId: LIVESTREAM_LAMBDA_ID,
        displayName: 'Winter-Fest Livestream',
        windowLabel: '18:00–21:00 UTC',
        protectionStatus: 'protected',
        policyDecision: 'Mutation Refused by Cedar',
        lastOutcome: protectedActionResult.outcome,
        reservedBudgetUsd:
          fullReplay.freeRunwayDepletionEarlier.freeRunway?.eventReserveStatus?.reservedUsd
            .displayUsd ?? '45.00',
        unchangedStateConfirmed: protectedActionResult.unchangedStateConfirmed,
      },
    ],
    revisions: [
      {
        schemaVersion: SCHEMA_VERSION_V1,
        incidentId: fullReplay.run1ProtectedLive.incident.incidentId,
        revision: 1,
        accountAlias: WINTER_FEST_ACCOUNT,
        region: WINTER_FEST_REGION,
        resourceId: LIVESTREAM_LAMBDA_ID,
        service: 'aws-lambda',
        status: fullReplay.run1ProtectedLive.incident.status,
        provenance: 'synthetic-fixture',
        evidence: replay.evidence.slice(0, 2),
        proposal: null,
        outstandingQuestion: null,
        recordedAtUtc: fullReplay.run1ProtectedLive.incident.lastObservedUtc,
      },
      {
        schemaVersion: SCHEMA_VERSION_V1,
        incidentId: replay.incident.incidentId,
        revision: 2,
        accountAlias: WINTER_FEST_ACCOUNT,
        region: WINTER_FEST_REGION,
        resourceId: REHEARSAL_LAMBDA_ID,
        service: 'aws-lambda',
        status: replay.incident.status,
        provenance: 'synthetic-fixture',
        evidence: [...replay.evidence],
        proposal: replay.proposal,
        outstandingQuestion:
          'Rehearsal window ended at 17:30 UTC. Approve dry-run cap (2) or pause (0) before Free credits deplete.',
        recordedAtUtc: replay.incident.lastObservedUtc,
      },
    ],
    auditHistory: [
      {
        sequence: protectedAudit.sequence,
        phase: 'a01-protected-check',
        outcome: protectedAudit.outcome,
        reason: protectedAudit.reason,
        recordedAtUtc: protectedAudit.recordedAtUtc,
        actorOrPolicyRef: protectedAudit.actorOrPolicyRef,
        proposalDigest: protectedAudit.proposalDigest,
        previousDigest: protectedAudit.previousDigest,
        entryDigest: protectedAudit.entryDigest,
      },
      {
        sequence: protectedAudit.sequence + 1,
        phase: 'dry-run-preview',
        outcome: replay.dryRunVerification.outcome,
        reason: replay.dryRunVerification.reason,
        recordedAtUtc: replay.dryRunVerification.evaluatedAtUtc,
        actorOrPolicyRef: 'policy:cedar-v1.0.0-ask-default',
        proposalDigest: replay.dryRunVerification.proposalDigest,
        previousDigest: protectedAudit.entryDigest,
      },
    ],
    policies: [
      {
        policyId: 'cedar-ask-dry-run-guard',
        policyVersion: 'cedar-v1.0.0-ask-default',
        status: 'active',
        summary:
          'Default Ask / Dry-Run Cedar policy: forbids mutations during globalPause, dryRun, non-opted-in protection, or protected windows.',
      },
      {
        policyId: 'winter-fest-livestream-shield',
        policyVersion: 'cedar-v1.0.0-ask-default',
        status: 'active',
        summary:
          'Protects Winter-Fest Livestream (18:00–21:00 UTC) from automated or operator concurrency caps.',
      },
    ],
    cedarPolicyText,
    earnedAutonomy: {
      cleanApprovals: 0,
      requiredApprovals: 3,
      standingPolicyEligible: false,
    },
    evidence: replay.evidence,
    proposal: replay.proposal,
    proposalStatus: 'pending',
    undoRequest: null,
    forecast: fullReplay.freeRunwayDepletionEarlier,
    freeForecast: fullReplay.freeRunwayDepletionEarlier,
    paidForecast: fullReplay.paidZeroCreditBaseline,
    notifications: [
      {
        id: 'notif-demo-1',
        severity: 'warning' as const,
        message: 'Winter rehearsal spike detected; Ask dry-run preview ready (mutations disabled).',
        recordedAtUtc: referenceUtc,
      },
      {
        id: 'notif-demo-2',
        severity: 'info' as const,
        message: 'Cedar refused mutation on protected Winter-Fest Livestream (18:00–21:00 UTC).',
        recordedAtUtc: fullReplay.run1ProtectedLive.incident.lastObservedUtc,
      },
    ],
  };

  const { server, getState } = createDashboardHttpServer({
    initialState,
    authConfig,
    expectedAccountAlias: WINTER_FEST_ACCOUNT,
    expectedAwsAccountId,
    approvalHandler: (ev) => workers.approvalEndpointHandler(ev),
    onApprovalResult: async ({ state: prevState, rawBody, result }) => {
      let action = 'decision';
      try {
        const parsed = JSON.parse(rawBody) as { action?: string };
        if (parsed.action) action = parsed.action;
      } catch {
        // ignore parse issues
      }
      const resObj = (result ?? {}) as {
        accepted?: boolean;
        outcome?: string;
        operationKey?: string | null;
      };
      const nowUtc = new Date().toISOString();
      const nextSeq = (prevState.auditHistory?.length ?? 0) + 1;
      const prevDigest =
        prevState.auditHistory?.[prevState.auditHistory.length - 1]?.entryDigest ?? '0'.repeat(64);
      const outcomeLabel =
        resObj.outcome ?? (resObj.accepted ? `${action}-accepted` : `${action}-rejected`);

      let nextProposalStatus = prevState.proposalStatus ?? 'pending';
      let nextUndoRequest: UndoRequest | null | undefined = prevState.undoRequest ?? null;
      let nextEarned = prevState.earnedAutonomy;

      if (action === 'approve' && resObj.accepted && resObj.operationKey && prevState.proposal) {
        const prop = prevState.proposal;
        await workers.initCallbackHandler({
          executionId,
          phase: 'undo',
          taskToken: 'local-demo-private-undo-token',
          proposal: prop,
        });

        const undoProposalId = `undo-${prop.proposalId}`;
        const undoExpiresAt = '2026-12-19T06:00:00Z';
        const expectedCurrentConfig = {
          reservedConcurrentExecutions: prop.parameters.reservedConcurrentExecutions,
          configVersion: `${prop.observedPreState.configVersion}-capped`,
        };
        const restoreTargetConfig = {
          reservedConcurrentExecutions: prop.observedPreState.reservedConcurrentExecutions,
          configVersion: prop.observedPreState.configVersion,
        };
        const undoDigest = createHash('sha256')
          .update(
            canonicalizeUndoForDigest({
              undoProposalId,
              executionId,
              originalOperationKey: resObj.operationKey,
              originalProposalId: prop.proposalId,
              originalProposalDigest: prop.proposalDigest,
              accountAlias: prop.accountAlias,
              region: prop.region,
              resourceId: prop.resourceId,
              service: 'aws-lambda',
              action: 'undo-lambda-concurrency-cap',
              dryRun: prop.dryRun,
              expectedCurrentConfig,
              restoreTargetConfig,
              policyVersion: prop.policyVersion,
              expiresAtUtc: undoExpiresAt,
            }),
          )
          .digest('hex');

        nextUndoRequest = {
          schemaVersion: SCHEMA_VERSION_V1,
          undoProposalId,
          executionId,
          originalOperationKey: resObj.operationKey,
          originalProposalId: prop.proposalId,
          originalProposalDigest: prop.proposalDigest,
          accountAlias: prop.accountAlias,
          region: prop.region,
          resourceId: prop.resourceId,
          service: 'aws-lambda',
          action: 'undo-lambda-concurrency-cap',
          dryRun: prop.dryRun,
          expectedCurrentConfig,
          restoreTargetConfig,
          policyVersion: prop.policyVersion,
          expiresAtUtc: undoExpiresAt,
          undoDigest,
          actor: {
            actorId: prevState.session.actorId ?? 'operator-winter-fest',
            actorType: 'human-operator',
            accountAlias: WINTER_FEST_ACCOUNT,
            expectedAwsAccountId,
            roles: ['credit-guard:approver', 'credit-guard:undo-operator'],
            authenticatedAtUtc: '2026-12-18T22:00:00Z',
            sessionExpiresAtUtc: '2026-12-19T06:00:00Z',
            mfaVerified: true,
          },
          decidedAtUtc: '2026-12-18T22:25:00Z',
          reason: 'Restore prior Lambda concurrency after backlog verification',
        };
        nextProposalStatus = 'approved';
        if (nextEarned) {
          const cleanApprovals = Math.min(
            nextEarned.requiredApprovals,
            nextEarned.cleanApprovals + 1,
          );
          nextEarned = {
            ...nextEarned,
            cleanApprovals,
            standingPolicyEligible: cleanApprovals >= nextEarned.requiredApprovals,
          };
        }
      } else if (action === 'decline' && outcomeLabel === 'denied-declined') {
        nextProposalStatus = 'declined';
        nextUndoRequest = null;
      } else if (action === 'undo' && resObj.accepted) {
        nextProposalStatus = 'undone';
        nextUndoRequest = null;
      }

      return {
        ...prevState,
        proposalStatus: nextProposalStatus,
        undoRequest: nextUndoRequest,
        ...(nextEarned ? { earnedAutonomy: nextEarned } : {}),
        auditHistory: [
          ...(prevState.auditHistory ?? []),
          {
            sequence: nextSeq,
            phase: `operator-${action}`,
            outcome: outcomeLabel,
            reason: `Operator submitted '${action}' for execution ${executionId} (${resObj.accepted ? 'callback delivered' : 'recorded'}).`,
            recordedAtUtc: nowUtc,
            actorOrPolicyRef: prevState.session.actorId ?? 'operator-winter-fest',
            previousDigest: prevDigest,
          },
        ],
        notifications: [
          {
            id: `notif-ui-${nextSeq}`,
            severity: resObj.accepted ? 'info' : 'warning',
            message: `Operator action '${action}' recorded: ${outcomeLabel}.`,
            recordedAtUtc: nowUtc,
          },
          ...prevState.notifications,
        ],
      };
    },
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

function buildLocalDemoOperatorJwt(ctx: DemoDashboardContext): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const headerB64 = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' }), 'utf8').toString('base64url');
  const payloadB64 = Buffer.from(
    JSON.stringify({
      iss: ctx.issuer,
      aud: ctx.audience,
      sub: 'operator-winter-fest',
      'cognito:groups': ['credit-guard:approver', 'credit-guard:undo-operator'],
      'cognito:amr': ['SOFTWARE_TOKEN_MFA'],
      auth_time: Math.min(nowSec - 60, Math.floor(Date.parse('2026-12-18T22:00:00Z') / 1000)),
      exp: Math.max(nowSec + 3600 * 8, Math.floor(Date.parse('2026-12-19T06:00:00Z') / 1000)),
      jti: `demo-cli-${nowSec}`,
    }),
    'utf8',
  ).toString('base64url');
  const sigB64 = createHmac('sha256', ctx.hmacSha256Secret)
    .update(`${headerB64}.${payloadB64}`)
    .digest('base64url');
  return `${headerB64}.${payloadB64}.${sigB64}`;
}

const entryArg = process.argv[1]?.replace(/\\/g, '/') ?? '';
if (entryArg.endsWith('/cli.js') || entryArg.endsWith('/cli.ts')) {
  const port = Number(process.env['PORT'] ?? 4173);
  const ctx = await buildDemoDashboardServer();
  const demoJwt = buildLocalDemoOperatorJwt(ctx);
  ctx.server.listen(port, '127.0.0.1', () => {
    const addr = ctx.server.address() as AddressInfo;
    console.log(
      `Credit Guard Dashboard listening on http://127.0.0.1:${addr.port} (executionId=${ctx.executionId}, mutations=false)`,
    );
    console.log(`Local Demo Operator Cognito-MFA JWT: ${demoJwt}`);
  });
}
