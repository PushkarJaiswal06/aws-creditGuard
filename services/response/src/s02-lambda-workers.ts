import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  DescribeExecutionCommand,
  GetExecutionHistoryCommand,
  SendTaskFailureCommand,
  SendTaskSuccessCommand,
  SFNClient,
} from '@aws-sdk/client-sfn';
import {
  AwsAccountIdSchema,
  createAwsSdkCloudWatchClient,
  createAwsSdkLambdaConfigClient,
  createSdkScopeExecutor,
  type CloudWatchMetricsClient,
  type LambdaConfigClient,
  type StsCallerIdentityClientFactory,
} from '@credit-guard/collectors';
import {
  AuthenticatedActorSchema,
  AwsRegionSchema,
  ContractValidationError,
  parsePriceCatalog,
  parseProposal,
  parseUndoRequest,
  parseWithBoundary,
  SCHEMA_VERSION_V1,
  UtcTimestampSchema,
  VerifiedSessionClaimsSchema,
  type AuthenticatedActor,
  type DurableActionResult,
  type FollowUpQueueSample,
  type FollowUpTelemetrySample,
  type FollowUpVerificationResult,
  type Funding,
  type PriceCatalog,
  type Proposal,
  type UndoRequest,
  type VerifiedSessionClaims,
} from '@credit-guard/contracts';
import type { AgentConfig } from '@strands-agents/sdk';
import { sha256Hex } from './audit-ledger.js';
import { createAwsSdkDynamoDbResponseStore } from './aws-dynamodb-store.js';
import type { DynamoDbResponseStore } from './dynamodb-store.js';
import {
  consumeSingleUseApproval,
  executeAuthorizedProposal,
  executeVerifiedUndo,
  initializePendingApproval,
  initializePendingUndoApproval,
  recoverAmbiguousOperation,
  verifyPostActionAndBacklog,
  verifyPostUndoRecovery,
} from './executor.js';
import {
  createAwsSdkLambdaConcurrencyControlClient,
  type LambdaConcurrencyControlClient,
} from './lambda-concurrency-client.js';
import {
  collectLiveFollowUpTelemetry,
  createAwsSdkSqsQueueHealthClient,
  type SqsQueueHealthClient,
} from './production-telemetry.js';
import {
  runScheduledScopedInvestigation,
  type ScheduledScopedInvestigationResult,
} from './scheduled-investigation.js';
import { prepareInvestigatorProposalForWorkflow } from './workflow.js';

export interface StepFunctionsCallbackClient {
  sendTaskSuccess(input: { readonly taskToken: string; readonly output: string }): Promise<void>;
  sendTaskFailure(input: {
    readonly taskToken: string;
    readonly error: string;
    readonly cause: string;
  }): Promise<void>;
  /**
   * Optional authoritative execution-history check for crash recovery when AWS
   * accepted SendTaskSuccess/Failure before local callback consumption persisted.
   */
  wasCallbackAlreadyAccepted?(input: {
    readonly executionId: string;
    readonly phase: 'execute' | 'undo';
  }): Promise<boolean>;
}

export function createAwsSdkStepFunctionsCallbackClient(params: {
  readonly region: string;
  readonly expectedAwsAccountId: string;
  readonly stateMachineArn?: string;
  readonly sdkClient?: SFNClient;
  readonly stsClientFactory?: StsCallerIdentityClientFactory;
}): StepFunctionsCallbackClient {
  const region = parseWithBoundary('region', AwsRegionSchema, params.region);
  const expectedAwsAccountId = parseWithBoundary(
    'expectedAwsAccountId',
    AwsAccountIdSchema,
    params.expectedAwsAccountId,
  );
  const sdkClient = params.sdkClient ?? new SFNClient({ region, maxAttempts: 2 });
  const executeScoped = createSdkScopeExecutor({
    sdkClient: sdkClient as unknown as { readonly config: Record<string, unknown> },
    clientName: 'StepFunctionsCallbackClient',
    expectedRegion: region,
    expectedAwsAccountId,
    maxAttempts: 2,
    stsClientFactory: params.stsClientFactory,
  });

  return {
    async sendTaskSuccess(input) {
      await executeScoped(() =>
        sdkClient.send(
          new SendTaskSuccessCommand({
            taskToken: input.taskToken,
            output: input.output,
          }),
        ),
      );
    },
    async sendTaskFailure(input) {
      await executeScoped(() =>
        sdkClient.send(
          new SendTaskFailureCommand({
            taskToken: input.taskToken,
            error: input.error,
            cause: input.cause,
          }),
        ),
      );
    },
    async wasCallbackAlreadyAccepted(input) {
      const executionArn = input.executionId.startsWith('arn:aws:states:')
        ? input.executionId
        : params.stateMachineArn
          ? `${params.stateMachineArn.replace(':stateMachine:', ':execution:')}:${input.executionId}`
          : null;
      if (!executionArn) return false;
      return executeScoped(async () => {
        const desc = await sdkClient.send(new DescribeExecutionCommand({ executionArn }));
        if (desc.status && desc.status !== 'RUNNING') {
          return true;
        }
        const history = await sdkClient.send(
          new GetExecutionHistoryCommand({ executionArn, maxResults: 50, reverseOrder: true }),
        );
        const statePrefix =
          input.phase === 'undo' ? 'AwaitingExplicitUndo' : 'WaitForApprovalCallback';
        return (history.events ?? []).some(
          (ev) =>
            (ev.type === 'TaskSucceeded' ||
              ev.type === 'TaskFailed' ||
              ev.type === 'TaskTimedOut' ||
              ev.type === 'TaskStateExited') &&
            (ev.stateExitedEventDetails?.name === statePrefix || ev.type === 'TaskSucceeded'),
        );
      });
    },
  };
}

export interface ServerJwtAuthConfig {
  readonly expectedIssuer: string;
  readonly expectedAudience: string;
  readonly hmacSha256Secret?: string;
  readonly trustApiGatewayAuthorizer: boolean;
}

export interface ApprovalHttpOrApiEvent {
  readonly version?: '2.0';
  readonly rawPath?: string;
  readonly body?: string | null;
  readonly isBase64Encoded?: boolean;
  readonly action?: 'approve' | 'decline' | 'undo';
  readonly executionId?: string;
  readonly proposal?: unknown;
  readonly undoRequest?: unknown;
  readonly authorizationHeader?: string;
  readonly headers?: Record<string, string | undefined>;
  readonly requestContext?: {
    readonly http?: {
      readonly method?: string;
      readonly path?: string;
    };
    readonly authorizer?: {
      readonly jwt?: {
        readonly claims?: Record<string, unknown>;
        readonly scopes?: readonly string[];
      };
    };
  };
}

export interface NormalizedApprovalRequest {
  readonly action: 'approve' | 'decline' | 'undo';
  readonly executionId: string;
  readonly proposal?: unknown;
  readonly undoRequest?: unknown;
  readonly authorizationHeader?: string;
  readonly headers?: Record<string, string | undefined>;
  readonly requestContext?: ApprovalHttpOrApiEvent['requestContext'];
}

/**
 * Normalizes direct structured events and API Gateway HTTP API v2 (`body` + `isBase64Encoded`)
 * envelopes while rejecting injected `sessionClaims` or `requestContext` inside the HTTP body.
 */
export function normalizeApprovalHttpEvent(event: ApprovalHttpOrApiEvent): NormalizedApprovalRequest {
  const rawRecord = event as unknown as Record<string, unknown>;
  if ('sessionClaims' in rawRecord && rawRecord['sessionClaims'] !== undefined) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'ForgedSessionClaimsRejected',
      'Client-supplied sessionClaims are rejected; authenticate via verified JWT or API Gateway authorizer.',
      [{ path: 'sessionClaims', message: 'Untrusted client sessionClaims disallowed' }],
    );
  }

  let bodyObj: Record<string, unknown> = {};
  if (event.body !== undefined && event.body !== null) {
    const rawBody = event.isBase64Encoded
      ? Buffer.from(event.body, 'base64').toString('utf8')
      : event.body;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'InvalidHttpJsonBody',
        'HTTP approval request body must be valid JSON',
        [{ path: 'body', message: 'Malformed JSON body' }],
      );
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'InvalidHttpJsonBody',
        'HTTP approval request body must be a JSON object',
        [{ path: 'body', message: 'Expected JSON object' }],
      );
    }
    bodyObj = parsed as Record<string, unknown>;
    if ('sessionClaims' in bodyObj || 'requestContext' in bodyObj) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'ForgedBodyClaimsRejected',
        'HTTP body must not supply sessionClaims or requestContext',
        [{ path: 'body', message: 'Forged identity fields in body rejected' }],
      );
    }
  }

  const action = (event.action ?? bodyObj['action']) as unknown;
  if (action !== 'approve' && action !== 'decline' && action !== 'undo') {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'InvalidApprovalAction',
      'Approval request requires action of approve, decline, or undo',
      [{ path: 'action', message: 'Invalid action' }],
    );
  }
  const executionId = (event.executionId ?? bodyObj['executionId']) as unknown;
  if (typeof executionId !== 'string' || executionId.trim().length === 0) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'InvalidExecutionId',
      'Approval request requires non-empty executionId',
      [{ path: 'executionId', message: 'Missing executionId' }],
    );
  }

  return {
    action,
    executionId,
    proposal: event.proposal ?? bodyObj['proposal'],
    undoRequest: event.undoRequest ?? bodyObj['undoRequest'],
    authorizationHeader: event.authorizationHeader,
    headers: event.headers,
    requestContext: event.requestContext,
  };
}

function decodeBase64UrlJson(segment: string): Record<string, unknown> {
  const padded = segment.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(segment.length / 4) * 4, '=');
  const raw = Buffer.from(padded, 'base64').toString('utf8');
  return JSON.parse(raw) as Record<string, unknown>;
}

/**
 * Verifies an HS256 JWT signature, `iss`, `aud`, `exp`, `nbf`, and `amr` claims,
 * or extracts Cognito/API Gateway HTTP API JWT authorizer claims when explicitly trusted.
 * Rejects forged body `sessionClaims`, invalid signatures, wrong issuer/audience, and unauthenticated invocations.
 */
export function verifyInboundIdentityClaims(params: {
  readonly event: ApprovalHttpOrApiEvent;
  readonly authConfig: ServerJwtAuthConfig;
  readonly expectedAccountAlias: string;
  readonly expectedAwsAccountId: string;
}): VerifiedSessionClaims {
  const rawAuthHeader =
    params.event.authorizationHeader ??
    params.event.headers?.['authorization'] ??
    params.event.headers?.['Authorization'];

  let rawClaims: Record<string, unknown> | null = null;
  const inDeployedLambda = Boolean(process.env['AWS_LAMBDA_FUNCTION_NAME']);

  if (
    params.authConfig.trustApiGatewayAuthorizer &&
    params.event.requestContext?.authorizer?.jwt?.claims
  ) {
    rawClaims = params.event.requestContext.authorizer.jwt.claims;
  } else if (!inDeployedLambda && rawAuthHeader && rawAuthHeader.startsWith('Bearer ')) {
    const token = rawAuthHeader.slice('Bearer '.length).trim();
    const parts = token.split('.');
    if (parts.length !== 3) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'InvalidJwtFormat',
        'Malformed Bearer JWT token',
        [{ path: 'authorizationHeader', message: 'Expected 3-segment JWT' }],
      );
    }
    const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
    const header = decodeBase64UrlJson(headerB64);
    if (header['alg'] !== 'HS256' || !params.authConfig.hmacSha256Secret) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'UnsupportedOrMissingVerifier',
        'Unsupported JWT algorithm or missing HMAC verification key',
        [{ path: 'authorizationHeader', message: 'JWT signature verification failed' }],
      );
    }
    const expectedSig = createHmac('sha256', params.authConfig.hmacSha256Secret)
      .update(`${headerB64}.${payloadB64}`)
      .digest();
    const providedSig = Buffer.from(
      sigB64.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(sigB64.length / 4) * 4, '='),
      'base64',
    );
    if (
      expectedSig.length !== providedSig.length ||
      !timingSafeEqual(expectedSig, providedSig)
    ) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'InvalidJwtSignature',
        'JWT signature verification failed',
        [{ path: 'authorizationHeader', message: 'Invalid signature' }],
      );
    }
    rawClaims = decodeBase64UrlJson(payloadB64);
  }

  if (!rawClaims) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'UnauthenticatedRequest',
      'Request lacks verified JWT signature or trusted API Gateway authorizer claims; direct unauthenticated invocations are denied.',
      [{ path: 'requestContext', message: 'Missing verified authentication boundary' }],
    );
  }

  if (rawClaims['iss'] !== params.authConfig.expectedIssuer) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'InvalidIssuer',
      `JWT issuer '${String(rawClaims['iss'])}' does not match expected '${params.authConfig.expectedIssuer}'`,
      [{ path: 'iss', message: 'Issuer mismatch' }],
    );
  }
  const aud = rawClaims['aud'] ?? rawClaims['client_id'];
  const audMatches = Array.isArray(aud)
    ? aud.includes(params.authConfig.expectedAudience)
    : aud === params.authConfig.expectedAudience;
  if (!audMatches) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'InvalidAudience',
      `JWT audience '${String(aud)}' does not match expected '${params.authConfig.expectedAudience}'`,
      [{ path: 'aud', message: 'Audience mismatch' }],
    );
  }

  const sub = String(rawClaims['sub'] ?? '');
  const rolesRaw = rawClaims['roles'] ?? rawClaims['cognito:groups'];
  const roles = Array.isArray(rolesRaw)
    ? rolesRaw.map(String)
    : typeof rolesRaw === 'string'
      ? rolesRaw.split(',').map((s) => s.trim()).filter(Boolean)
      : [];
  const amrRaw = rawClaims['amr'] ?? rawClaims['cognito:amr'];
  const amr = Array.isArray(amrRaw)
    ? amrRaw.map(String)
    : typeof amrRaw === 'string'
      ? amrRaw.split(',').map((s) => s.trim()).filter(Boolean)
      : [];
  const normalizedAmr = amr.map((entry) => {
    const lower = entry.toLowerCase();
    if (lower === 'software_token_mfa' || lower === 'sms_mfa' || lower === 'mfa') return 'mfa';
    return lower;
  });
  const acr = typeof rawClaims['acr'] === 'string' ? rawClaims['acr'].toLowerCase() : '';
  if (normalizedAmr.length === 0 && (acr.includes('mfa') || acr.includes('aal2') || acr.includes('aal3'))) {
    normalizedAmr.push('mfa');
  }

  const authTimeSec = Number(rawClaims['auth_time']);
  const expSec = Number(rawClaims['exp']);
  if (!Number.isFinite(authTimeSec) || !Number.isFinite(expSec)) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'InvalidTokenTimestamps',
      'JWT requires numeric auth_time and exp claims',
      [{ path: 'exp', message: 'Invalid auth_time or exp' }],
    );
  }

  return parseWithBoundary('VerifiedSessionClaims', VerifiedSessionClaimsSchema, {
    schemaVersion: SCHEMA_VERSION_V1,
    issuer: String(rawClaims['iss']),
    subjectId: sub,
    accountAlias: String(rawClaims['account_alias'] ?? params.expectedAccountAlias),
    expectedAwsAccountId: String(
      rawClaims['aws_account_id'] ?? params.expectedAwsAccountId,
    ),
    roles,
    authTimeUtc: new Date(authTimeSec * 1000).toISOString(),
    expiresAtUtc: new Date(expSec * 1000).toISOString(),
    amr: normalizedAmr,
    tokenId: String(rawClaims['jti'] ?? ''),
  });
}

export async function authenticateServerSessionActor(params: {
  readonly store: DynamoDbResponseStore;
  readonly claims: unknown;
  readonly expectedAccountAlias: string;
  readonly expectedAwsAccountId: string;
  readonly serviceClock: () => string;
}): Promise<AuthenticatedActor> {
  const claims: VerifiedSessionClaims = parseWithBoundary(
    'VerifiedSessionClaims',
    VerifiedSessionClaimsSchema,
    params.claims,
  );
  const nowUtc = parseWithBoundary('nowUtc', UtcTimestampSchema, params.serviceClock());
  const nowMs = Date.parse(nowUtc);

  if (
    claims.accountAlias !== params.expectedAccountAlias ||
    claims.expectedAwsAccountId !== params.expectedAwsAccountId
  ) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'CrossAccountSessionDenied',
      'Verified session account scope does not match deployment account',
      [{ path: 'expectedAwsAccountId', message: 'Cross-account session rejected' }],
    );
  }
  if (nowMs < Date.parse(claims.authTimeUtc) || nowMs >= Date.parse(claims.expiresAtUtc)) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'SessionExpired',
      'Server session is expired or not yet valid',
      [{ path: 'expiresAtUtc', message: 'Session expired' }],
    );
  }

  const mfaSatisfied =
    claims.amr.includes('mfa') || claims.amr.includes('hwk') || claims.amr.includes('otp');
  if (!mfaSatisfied) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'MfaRequired',
      'Verified session claims lack MFA authentication method reference (amr)',
      [{ path: 'amr', message: 'MFA assurance required' }],
    );
  }

  const trustedActor = await params.store.getTrustedActorIdentity(claims.subjectId);
  if (!trustedActor) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'UntrustedActor',
      `Actor '${claims.subjectId}' is not registered in trusted control-plane store`,
      [{ path: 'subjectId', message: 'Actor not in trusted registry' }],
    );
  }
  if (
    trustedActor.accountAlias !== claims.accountAlias ||
    trustedActor.expectedAwsAccountId !== claims.expectedAwsAccountId
  ) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'ActorScopeMismatch',
      'Trusted actor scope disagrees with session claims',
      [{ path: 'subjectId', message: 'Trusted actor scope mismatch' }],
    );
  }

  const effectiveRoles = trustedActor.roles.filter((r) => claims.roles.includes(r));
  if (effectiveRoles.length === 0) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'UnauthorizedRoles',
      'Session lacks any role permitted in trusted actor registry',
      [{ path: 'roles', message: 'No authorized role in intersection' }],
    );
  }

  return AuthenticatedActorSchema.parse({
    actorId: trustedActor.actorId,
    actorType: 'human-operator',
    accountAlias: trustedActor.accountAlias,
    expectedAwsAccountId: trustedActor.expectedAwsAccountId,
    roles: effectiveRoles,
    authenticatedAtUtc: claims.authTimeUtc,
    sessionExpiresAtUtc: claims.expiresAtUtc,
    mfaVerified: true,
  });
}

export interface S02WorkerDependencies {
  readonly store: DynamoDbResponseStore;
  readonly lambdaClient: LambdaConcurrencyControlClient;
  readonly callbackClient: StepFunctionsCallbackClient;
  readonly authConfig: ServerJwtAuthConfig;
  readonly serviceClock: () => string;
  readonly accountAlias: string;
  readonly expectedAwsAccountId: string;
  readonly region: string;
  readonly mutationsEnabled: boolean;
  readonly allowedMutationArn?: string;
  readonly mutationsArmedUntilUtc?: string;
  readonly telemetryClients?: {
    readonly metricsClient: CloudWatchMetricsClient;
    readonly lambdaConfigClient: LambdaConfigClient;
    readonly sqsClient?: SqsQueueHealthClient | null;
    readonly priceCatalog?: PriceCatalog;
    readonly queueUrlResolver?: (queueName: string) => string | null;
  };
  readonly investigatorConfig?: {
    readonly bedrockEnabled?: boolean;
    readonly bedrockModelId?: string;
    readonly model?: NonNullable<AgentConfig['model']>;
    readonly timeoutMs?: number;
    readonly defaultResourceId?: string;
    readonly defaultFunctionName?: string;
    readonly defaultPriceVersion?: string;
  };
}

export interface S02WorkerHandlers {
  initCallbackHandler(event: {
    readonly phase?: 'execute' | 'undo';
    readonly executionId: string;
    readonly taskToken: string;
    readonly proposal: unknown;
    readonly originalOperationKey?: string;
  }): Promise<{
    readonly status: 'WAIT_REGISTERED';
    readonly phase: 'execute' | 'undo';
    readonly executionId: string;
    readonly proposalId: string;
    readonly proposalDigest: string;
  }>;

  approvalEndpointHandler(event: ApprovalHttpOrApiEvent): Promise<{
    readonly accepted: boolean;
    readonly outcome: string;
    readonly operationKey: string | null;
    readonly outboxId: string | null;
    readonly callbackDelivered: boolean;
  }>;

  retryOutboxDeliveryHandler(event?: {
    readonly executionId?: string;
    readonly proposalId?: string;
    readonly source?: string;
    readonly 'detail-type'?: string;
    readonly maxItems?: number;
    readonly maxAttempts?: number;
  }): Promise<{
    readonly deliveredCount: number;
    readonly reconciledCount?: number;
    readonly deadLetteredCount?: number;
  }>;

  consumeAndLockHandler(event: {
    readonly executionId: string;
    readonly proposal: unknown;
    readonly operationKey: string;
    readonly actorOrPolicyRef: string;
  }): Promise<{
    readonly preCheckOutcome: 'PERMIT' | 'HOLD' | 'DENY';
    readonly executionId: string;
    readonly operationKey: string;
    readonly actorOrPolicyRef: string;
    readonly proposal: Proposal;
    readonly reason: string;
  }>;

  executeCapHandler(event: {
    readonly executionId: string;
    readonly proposal: unknown;
    readonly operationKey: string;
    readonly authorizationMode?: 'human-approval' | 'standing-policy-automation';
    readonly standingPolicyId?: string | null;
    readonly actorOrPolicyRef: string;
  }): Promise<DurableActionResult>;

  recoverAmbiguousHandler(event: {
    readonly executionId: string;
    readonly operationKey: string;
    readonly actorOrPolicyRef: string;
  }): Promise<DurableActionResult>;

  verifyFollowUpHandler(event: {
    readonly executionId: string;
    readonly incidentId: string;
    readonly operationKey: string;
    readonly actorOrPolicyRef: string;
    readonly phase?: 'post-cap' | 'post-undo';
  }): Promise<FollowUpVerificationResult>;

  executeUndoHandler(event: {
    readonly executionId: string;
    readonly undoRequest: unknown;
  }): Promise<DurableActionResult>;

  scheduledInvestigatorHandler(event?: {
    readonly source?: string;
    readonly 'detail-type'?: string;
    readonly resourceId?: string;
    readonly functionName?: string;
    readonly funding?: Funding;
    readonly priceVersion?: string;
    readonly priceCatalog?: PriceCatalog;
    readonly queryWindow?: { readonly startUtc: string; readonly endUtc: string };
    readonly forecastHorizon?: { readonly startUtc: string; readonly endUtc: string };
    readonly lookbackMinutes?: number;
    readonly settleDelaySeconds?: number;
    readonly forecastHours?: number;
    readonly dryRun?: boolean;
  }): Promise<ScheduledScopedInvestigationResult>;
}

/**
 * Factory building the S02 Step Functions Standard Lambda worker handlers.
 */
export function createS02WorkerHandlers(deps: S02WorkerDependencies): S02WorkerHandlers {
  return {
    async initCallbackHandler(event) {
      const nowUtc = parseWithBoundary('nowUtc', UtcTimestampSchema, deps.serviceClock());
      const phase = event.phase ?? 'execute';
      const proposal = prepareInvestigatorProposalForWorkflow(event.proposal);
      if (proposal.accountAlias !== deps.accountAlias || proposal.region !== deps.region) {
        throw new ContractValidationError(
          'INVALID_CONTRACT',
          'ScopeMismatch',
          'Proposal accountAlias or region does not match worker scope',
          [{ path: 'proposal', message: 'Worker scope mismatch' }],
        );
      }

      const tokenDigest = sha256Hex(event.taskToken);
      await deps.store.putPrivateCallbackRecord({
        schemaVersion: SCHEMA_VERSION_V1,
        pk: `CALLBACK#${event.executionId}`,
        sk: `PHASE#${phase}`,
        version: 1,
        executionId: event.executionId,
        phase,
        proposalId: proposal.proposalId,
        proposalDigest: proposal.proposalDigest,
        expiresAtUtc: proposal.expiresAtUtc,
        taskToken: event.taskToken,
        tokenDigest,
        consumed: false,
        createdAtUtc: nowUtc,
      });

      if (phase === 'execute') {
        await initializePendingApproval({
          store: deps.store,
          proposal,
          executionId: event.executionId,
        });
        await deps.store.saveExecutionSnapshotIfVersion(
          {
            schemaVersion: SCHEMA_VERSION_V1,
            version: 1,
            executionId: event.executionId,
            stateMachineType: 'STANDARD',
            currentState: 'WaitForApprovalCallback',
            incidentId: proposal.incidentId,
            proposalId: proposal.proposalId,
            proposalDigest: proposal.proposalDigest,
            targetKey: `${proposal.accountAlias}::${proposal.region}::${proposal.service}::${proposal.resourceId}`,
            taskTokenDigest: tokenDigest,
            executeOperationKey: null,
            undoOperationKey: null,
            lastActionResult: null,
            lastFollowUpVerification: null,
            auditSequenceHead: 0,
            auditCheckpointDigest: '0'.repeat(64),
            transitionHistory: [
              {
                fromState: 'WaitForApprovalCallback',
                toState: 'WaitForApprovalCallback',
                atUtc: nowUtc,
                note: 'Callback wait initialized; encrypted/private token saved server-side.',
              },
            ],
            updatedAtUtc: nowUtc,
          },
          null,
        );
      }

      // NEVER return taskToken to callers/browser!
      return {
        status: 'WAIT_REGISTERED',
        phase,
        executionId: event.executionId,
        proposalId: proposal.proposalId,
        proposalDigest: proposal.proposalDigest,
      };
    },

    async approvalEndpointHandler(rawEvent) {
      const nowUtc = parseWithBoundary('nowUtc', UtcTimestampSchema, deps.serviceClock());
      const event = normalizeApprovalHttpEvent(rawEvent);
      const claims = verifyInboundIdentityClaims({
        event: rawEvent,
        authConfig: deps.authConfig,
        expectedAccountAlias: deps.accountAlias,
        expectedAwsAccountId: deps.expectedAwsAccountId,
      });
      const actor = await authenticateServerSessionActor({
        store: deps.store,
        claims,
        expectedAccountAlias: deps.accountAlias,
        expectedAwsAccountId: deps.expectedAwsAccountId,
        serviceClock: deps.serviceClock,
      });

      const phase: 'execute' | 'undo' = event.action === 'undo' ? 'undo' : 'execute';
      const privateCallback = await deps.store.getPrivateCallbackRecord(event.executionId, phase);
      if (!privateCallback || privateCallback.consumed) {
        return {
          accepted: false,
          outcome: 'denied-callback-token-mismatch',
          operationKey: null,
          outboxId: null,
          callbackDelivered: false,
        };
      }

      if (event.action === 'undo') {
        const undoReq: UndoRequest = parseUndoRequest(event.undoRequest);
        if (undoReq.actor.actorId !== actor.actorId || undoReq.executionId !== event.executionId) {
          throw new ContractValidationError(
            'INVALID_CONTRACT',
            'ActorOrExecutionMismatch',
            'Undo request actor and executionId must match authenticated session and execution',
            [{ path: 'undoRequest', message: 'Actor/execution mismatch' }],
          );
        }
        const boundUndo: UndoRequest = { ...undoReq, actor, decidedAtUtc: nowUtc };
        await initializePendingUndoApproval({ store: deps.store, undoRequest: boundUndo });

        const undoOutboxId = `outbox-undo-${event.executionId}-${undoReq.undoProposalId}`;
        const undoOutbox = {
          schemaVersion: SCHEMA_VERSION_V1,
          pk: `OUTBOX#${undoReq.undoProposalId}`,
          sk: `ITEM#${undoOutboxId}`,
          version: 1,
          outboxId: undoOutboxId,
          phase: 'undo' as const,
          executionId: event.executionId,
          proposalId: undoReq.undoProposalId,
          proposalDigest: undoReq.undoDigest,
          operationKey: `op-undo-${undoReq.undoProposalId}`,
          decision: 'undo' as const,
          taskTokenDigest: privateCallback.tokenDigest,
          deliveryStatus: 'PENDING_CALLBACK' as const,
          attemptCount: 0,
          createdAtUtc: nowUtc,
          deliveredAtUtc: null,
        };
        await deps.store.putOutboxItemIfAbsent(undoOutbox);
        let callbackDelivered = false;
        try {
          await deps.callbackClient.sendTaskSuccess({
            taskToken: privateCallback.taskToken,
            output: JSON.stringify({
              undoAuthorized: true,
              executionId: event.executionId,
              undoRequest: boundUndo,
            }),
          });
          await deps.store.consumePrivateCallbackRecordConditionally({
            executionId: event.executionId,
            phase: 'undo',
            expectedVersion: privateCallback.version,
          });
          await deps.store
            .markOutboxDeliveredConditionally(undoOutboxId, 1, nowUtc)
            .catch(() => undefined);
          callbackDelivered = true;
        } catch {
          callbackDelivered = false;
        }
        return {
          accepted: true,
          outcome: 'undo-registered',
          operationKey: null,
          outboxId: undoOutboxId,
          callbackDelivered,
        };
      }

      const proposal = parseProposal(event.proposal);
      if (
        privateCallback.proposalId !== proposal.proposalId ||
        privateCallback.proposalDigest !== proposal.proposalDigest
      ) {
        return {
          accepted: false,
          outcome: 'denied-digest-mismatch',
          operationKey: null,
          outboxId: null,
          callbackDelivered: false,
        };
      }

      const consumeRes = await consumeSingleUseApproval({
        store: deps.store,
        proposal,
        executionId: event.executionId,
        submission: {
          schemaVersion: SCHEMA_VERSION_V1,
          executionId: event.executionId,
          proposalId: proposal.proposalId,
          proposalDigest: proposal.proposalDigest,
          accountAlias: proposal.accountAlias,
          region: proposal.region,
          resourceId: proposal.resourceId,
          service: 'aws-lambda',
          action: proposal.action,
          decision: event.action,
          actor,
          decidedAtUtc: nowUtc,
          taskToken: privateCallback.taskToken,
        },
        trustedClock: deps.serviceClock,
      });

      let callbackDelivered = false;
      if (consumeRes.outboxItem) {
        try {
          if (consumeRes.accepted && consumeRes.operationKey) {
            await deps.callbackClient.sendTaskSuccess({
              taskToken: privateCallback.taskToken,
              output: JSON.stringify({
                executionId: event.executionId,
                proposal,
                operationKey: consumeRes.operationKey,
                actorOrPolicyRef: actor.actorId,
              }),
            });
          } else {
            await deps.callbackClient.sendTaskFailure({
              taskToken: privateCallback.taskToken,
              error: 'ApprovalDeclined',
              cause: consumeRes.reason,
            });
          }
          await deps.store.consumePrivateCallbackRecordConditionally({
            executionId: event.executionId,
            phase: 'execute',
            expectedVersion: privateCallback.version,
          });
          await deps.store.markOutboxDeliveredConditionally(
            consumeRes.outboxItem.outboxId,
            consumeRes.outboxItem.version,
            deps.serviceClock(),
          );
          callbackDelivered = true;
        } catch {
          // Leave PENDING_CALLBACK in outbox for retryOutboxDeliveryHandler
          callbackDelivered = false;
        }
      }

      return {
        accepted: consumeRes.accepted,
        outcome: consumeRes.outcome,
        operationKey: consumeRes.operationKey,
        outboxId: consumeRes.outboxItem?.outboxId ?? null,
        callbackDelivered,
      };
    },

    async retryOutboxDeliveryHandler(event) {
      const nowUtc = parseWithBoundary('nowUtc', UtcTimestampSchema, deps.serviceClock());
      const nowMs = Date.parse(nowUtc);
      const maxAttempts = event?.maxAttempts ?? 5;
      const pending = event?.proposalId
        ? await deps.store.listPendingOutboxItems(event.proposalId)
        : await deps.store.listAllPendingOutboxItems(event?.maxItems ?? 25);
      let deliveredCount = 0;
      let reconciledCount = 0;
      let deadLetteredCount = 0;
      for (const item of pending) {
        if (!item.executionId) continue;
        if (event?.executionId && item.executionId !== event.executionId) continue;
        const phase: 'execute' | 'undo' = item.phase ?? 'execute';
        const privateCallback = await deps.store.getPrivateCallbackRecord(item.executionId, phase);
        if (!privateCallback || item.taskTokenDigest !== privateCallback.tokenDigest) {
          await deps.store
            .recordOutboxAttemptFailureConditionally({
              outboxId: item.outboxId,
              expectedVersion: item.version,
              errorMessage: 'Private callback record missing or digest mismatch',
              deadLetter: true,
            })
            .catch(() => undefined);
          deadLetteredCount += 1;
          continue;
        }

        // Authoritative recovery check: local consumed OR Step Functions history already accepted callback
        const alreadyAcceptedInAws =
          !privateCallback.consumed && deps.callbackClient.wasCallbackAlreadyAccepted
            ? await deps.callbackClient
                .wasCallbackAlreadyAccepted({ executionId: item.executionId, phase })
                .catch(() => false)
            : false;

        if (privateCallback.consumed || alreadyAcceptedInAws) {
          if (!privateCallback.consumed && alreadyAcceptedInAws) {
            await deps.store
              .consumePrivateCallbackRecordConditionally({
                executionId: item.executionId,
                phase,
                expectedVersion: privateCallback.version,
              })
              .catch(() => undefined);
          }
          await deps.store
            .markOutboxDeliveredConditionally(item.outboxId, item.version, nowUtc)
            .catch(() => undefined);
          reconciledCount += 1;
          continue;
        }

        let claimedItem = item;
        try {
          claimedItem = await deps.store.claimOutboxDispatchConditionally(
            item.outboxId,
            item.version,
            nowUtc,
          );
        } catch {
          // Concurrent retry worker already claimed or updated this item
          continue;
        }

        try {
          if (nowMs >= Date.parse(privateCallback.expiresAtUtc)) {
            await deps.callbackClient.sendTaskFailure({
              taskToken: privateCallback.taskToken,
              error: 'ApprovalExpired',
              cause: 'Approval callback expired before retry delivery',
            });
          } else if (item.decision === 'approve') {
            const approval = await deps.store.getApproval(item.proposalId);
            await deps.callbackClient.sendTaskSuccess({
              taskToken: privateCallback.taskToken,
              output: JSON.stringify({
                executionId: item.executionId,
                proposalId: item.proposalId,
                operationKey: item.operationKey,
                actorOrPolicyRef: approval?.actorId ?? 'operator',
              }),
            });
          } else if (item.decision === 'undo') {
            const undoApproval = await deps.store.getUndoApproval(item.proposalId);
            await deps.callbackClient.sendTaskSuccess({
              taskToken: privateCallback.taskToken,
              output: JSON.stringify({
                undoAuthorized: true,
                executionId: item.executionId,
                undoProposalId: item.proposalId,
                undoDigest: item.proposalDigest,
                actorId: undoApproval?.actorId ?? 'operator',
              }),
            });
          } else {
            await deps.callbackClient.sendTaskFailure({
              taskToken: privateCallback.taskToken,
              error: item.decision === 'expire' ? 'ApprovalExpired' : 'ApprovalDeclined',
              cause: `Outbox retry delivered ${item.decision}`,
            });
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const errName = err instanceof Error ? err.name : '';
          const isPermanentTokenErr = errName === 'InvalidToken' || errName === 'TaskTimedOut';
          const deadLetter = isPermanentTokenErr || claimedItem.attemptCount + 1 >= maxAttempts;
          await deps.store
            .recordOutboxAttemptFailureConditionally({
              outboxId: claimedItem.outboxId,
              expectedVersion: claimedItem.version,
              errorMessage: msg,
              deadLetter,
            })
            .catch(() => undefined);
          if (deadLetter) deadLetteredCount += 1;
          continue;
        }

        try {
          await deps.store.consumePrivateCallbackRecordConditionally({
            executionId: item.executionId,
            phase,
            expectedVersion: privateCallback.version,
          });
        } catch {
          continue;
        }
        await deps.store
          .markOutboxDeliveredConditionally(claimedItem.outboxId, claimedItem.version, nowUtc)
          .catch(() => undefined);
        deliveredCount += 1;
      }
      return { deliveredCount, reconciledCount, deadLetteredCount };
    },

    async consumeAndLockHandler(event) {
      const proposal = parseProposal(event.proposal);
      const approval = await deps.store.getApproval(proposal.proposalId);
      const lock = await deps.store.getTargetLock(
        `${proposal.accountAlias}::${proposal.region}::${proposal.service}::${proposal.resourceId}`,
      );
      if (lock?.heldDueToUncertainty) {
        return {
          preCheckOutcome: 'HOLD',
          executionId: event.executionId,
          operationKey: event.operationKey,
          actorOrPolicyRef: event.actorOrPolicyRef,
          proposal,
          reason: lock.holdReason ?? 'Target held due to prior uncertainty',
        };
      }
      if (
        !approval ||
        approval.status !== 'APPROVED_CONSUMED' ||
        approval.consumedOperationKey !== event.operationKey
      ) {
        return {
          preCheckOutcome: 'DENY',
          executionId: event.executionId,
          operationKey: event.operationKey,
          actorOrPolicyRef: event.actorOrPolicyRef,
          proposal,
          reason: 'Approval record missing or not consumed for operationKey',
        };
      }
      return {
        preCheckOutcome: 'PERMIT',
        executionId: event.executionId,
        operationKey: event.operationKey,
        actorOrPolicyRef: event.actorOrPolicyRef,
        proposal,
        reason: 'Approval verified; proceeding to Cedar pre-check and executor.',
      };
    },

    async executeCapHandler(event) {
      const proposal = parseProposal(event.proposal);
      const nowUtc = parseWithBoundary('nowUtc', UtcTimestampSchema, deps.serviceClock());
      const fnName = proposal.resourceId.startsWith('lambda:')
        ? proposal.resourceId.slice('lambda:'.length)
        : proposal.resourceId;
      const targetArn = `arn:aws:lambda:${deps.region}:${deps.expectedAwsAccountId}:function:${fnName}`;
      const armingWindowValid =
        !deps.allowedMutationArn && !deps.mutationsArmedUntilUtc
          ? true
          : Boolean(
              deps.allowedMutationArn === targetArn &&
                deps.mutationsArmedUntilUtc &&
                Date.parse(nowUtc) < Date.parse(deps.mutationsArmedUntilUtc),
            );
      return executeAuthorizedProposal({
        store: deps.store,
        lambdaClient: deps.lambdaClient,
        proposal,
        executionId: event.executionId,
        operationKey: event.operationKey,
        authorizationMode: event.authorizationMode ?? 'human-approval',
        standingPolicyId: event.standingPolicyId ?? null,
        actorOrPolicyRef: event.actorOrPolicyRef,
        nowUtc,
        trustedClock: deps.serviceClock,
        killSwitchEngaged: !(deps.mutationsEnabled && armingWindowValid),
      });
    },

    async recoverAmbiguousHandler(event) {
      return recoverAmbiguousOperation({
        store: deps.store,
        lambdaClient: deps.lambdaClient,
        operationKey: event.operationKey,
        actorOrPolicyRef: event.actorOrPolicyRef,
        recoveredAtUtc: deps.serviceClock(),
        trustedClock: deps.serviceClock,
      });
    },

    async verifyFollowUpHandler(event) {
      if (!deps.telemetryClients) {
        throw new ContractValidationError(
          'INVALID_CONTRACT',
          'MissingTelemetryClients',
          'verifyFollowUpHandler requires scoped live AWS telemetryClients; event-supplied telemetry is untrusted.',
          [{ path: 'telemetryClients', message: 'Live telemetry clients required' }],
        );
      }
      const nowUtc = parseWithBoundary('nowUtc', UtcTimestampSchema, deps.serviceClock());
      const op = await deps.store.getOperation(event.operationKey);
      if (!op) {
        throw new Error(`Operation '${event.operationKey}' missing during verification`);
      }
      const intent = await deps.store.getTrustedWorkloadIntent(
        op.accountAlias,
        op.region,
        op.resourceId,
      );
      if (!intent) {
        throw new Error(`Trusted WorkloadIntent missing for '${op.resourceId}'`);
      }

      const catalog =
        deps.telemetryClients.priceCatalog ??
        (await deps.store.getTrustedPriceCatalog('lambda-rates-v1.0.0')) ??
        parsePriceCatalog({
          schemaVersion: SCHEMA_VERSION_V1,
          priceVersion: 'missing-catalog',
          publishedAtUtc: nowUtc,
          currency: 'USD',
          rates: [],
        });

      const functionName = op.resourceId.startsWith('lambda:')
        ? op.resourceId.slice('lambda:'.length)
        : op.resourceId;
      const queueName = intent.queueSnapshot?.queueName ?? null;
      const queueUrl =
        queueName && deps.telemetryClients.queueUrlResolver
          ? deps.telemetryClients.queueUrlResolver(queueName)
          : null;

      // Pre-action baseline from persisted live telemetry (never from caller event!)
      const preTelemetry = await deps.store.getLatestLiveTelemetrySample(
        op.accountAlias,
        op.region,
        op.resourceId,
      );

      const postWindowStartUtc = op.updatedAtUtc;
      const postWindowEndUtc =
        Date.parse(nowUtc) > Date.parse(postWindowStartUtc)
          ? nowUtc
          : new Date(Date.parse(postWindowStartUtc) + 60_000).toISOString();

      const live = await collectLiveFollowUpTelemetry({
        config: {
          productionMode: true,
          accountAlias: op.accountAlias,
          expectedAwsAccountId: deps.expectedAwsAccountId,
          region: op.region,
          resourceId: op.resourceId,
          functionName,
          maxMetricAgeSeconds: intent.currentConfig.maxAgeSeconds,
          maxQueueAgeSeconds: intent.queueSnapshot?.maxAgeSeconds ?? 300,
          queueUrl,
        },
        store: deps.store,
        priceCatalog: catalog,
        metricsClient: deps.telemetryClients.metricsClient,
        lambdaConfigClient: deps.telemetryClients.lambdaConfigClient,
        sqsClient: deps.telemetryClients.sqsClient ?? null,
        windowStartUtc: postWindowStartUtc,
        windowEndUtc: postWindowEndUtc,
        serviceClock: deps.serviceClock,
      });

      if (event.phase === 'post-undo') {
        return verifyPostUndoRecovery({
          store: deps.store,
          lambdaClient: deps.lambdaClient,
          incidentId: event.incidentId,
          undoOperationKey: event.operationKey,
          queueSnapshot: live.queueSample,
          postUndoTelemetry: live.telemetrySample,
          verifiedAtUtc: nowUtc,
          trustedClock: deps.serviceClock,
          actorOrPolicyRef: event.actorOrPolicyRef,
        });
      }

      return verifyPostActionAndBacklog({
        store: deps.store,
        lambdaClient: deps.lambdaClient,
        incidentId: event.incidentId,
        operationKey: event.operationKey,
        preActionTelemetry: preTelemetry,
        postActionTelemetry: live.telemetrySample,
        queueSnapshot: live.queueSample,
        verifiedAtUtc: nowUtc,
        trustedClock: deps.serviceClock,
        actorOrPolicyRef: event.actorOrPolicyRef,
      });
    },

    async executeUndoHandler(event) {
      const parsedUndo = parseUndoRequest(event.undoRequest);
      const nowUtc = parseWithBoundary('nowUtc', UtcTimestampSchema, deps.serviceClock());
      const fnName = parsedUndo.resourceId.startsWith('lambda:')
        ? parsedUndo.resourceId.slice('lambda:'.length)
        : parsedUndo.resourceId;
      const targetArn = `arn:aws:lambda:${deps.region}:${deps.expectedAwsAccountId}:function:${fnName}`;
      const armingWindowValid =
        !deps.allowedMutationArn && !deps.mutationsArmedUntilUtc
          ? true
          : Boolean(
              deps.allowedMutationArn === targetArn &&
                deps.mutationsArmedUntilUtc &&
                Date.parse(nowUtc) < Date.parse(deps.mutationsArmedUntilUtc),
            );
      return executeVerifiedUndo({
        store: deps.store,
        lambdaClient: deps.lambdaClient,
        undoRequest: event.undoRequest,
        trustedClock: deps.serviceClock,
        killSwitchEngaged: !(deps.mutationsEnabled && armingWindowValid),
      });
    },

    async scheduledInvestigatorHandler(event) {
      if (!deps.telemetryClients) {
        throw new ContractValidationError(
          'INVALID_CONTRACT',
          'MissingTelemetryClients',
          'scheduledInvestigatorHandler requires scoped live AWS telemetryClients.',
          [{ path: 'telemetryClients', message: 'Live telemetry clients required' }],
        );
      }
      const nowUtc = parseWithBoundary('nowUtc', UtcTimestampSchema, deps.serviceClock());
      const nowMs = Date.parse(nowUtc);
      const settleMs = (event?.settleDelaySeconds ?? 60) * 1000;
      const settledEndMs = nowMs - settleMs;
      const lookbackMs = (event?.lookbackMinutes ?? 15) * 60_000;
      const forecastMs = (event?.forecastHours ?? 12) * 3_600_000;
      const queryWindow = event?.queryWindow ?? {
        startUtc: new Date(settledEndMs - lookbackMs).toISOString(),
        endUtc: new Date(settledEndMs).toISOString(),
      };
      const forecastHorizon = event?.forecastHorizon ?? {
        startUtc: nowUtc,
        endUtc: new Date(nowMs + forecastMs).toISOString(),
      };
      const resourceId = event?.resourceId ?? deps.investigatorConfig?.defaultResourceId;
      const functionName = event?.functionName ?? deps.investigatorConfig?.defaultFunctionName;
      if (!resourceId || !functionName) {
        throw new ContractValidationError(
          'INVALID_CONTRACT',
          'MissingScheduledTargetConfig',
          'scheduledInvestigatorHandler requires configured target resourceId and functionName.',
          [{ path: 'resourceId', message: 'Target configuration required' }],
        );
      }
      return runScheduledScopedInvestigation({
        store: deps.store,
        metricsClient: deps.telemetryClients.metricsClient,
        lambdaConfigClient: deps.telemetryClients.lambdaConfigClient,
        accountAlias: deps.accountAlias,
        expectedAwsAccountId: deps.expectedAwsAccountId,
        region: deps.region,
        resourceId,
        functionName,
        funding: event?.funding,
        priceCatalog: event?.priceCatalog ?? deps.telemetryClients.priceCatalog,
        priceVersion:
          event?.priceVersion ?? deps.investigatorConfig?.defaultPriceVersion ?? 'lambda-rates-v1.0.0',
        queryWindow,
        forecastHorizon,
        dryRun: event?.dryRun ?? true,
        serviceClock: deps.serviceClock,
        bedrockEnabled: deps.investigatorConfig?.bedrockEnabled,
        bedrockModelId: deps.investigatorConfig?.bedrockModelId,
        model: deps.investigatorConfig?.model,
        timeoutMs: deps.investigatorConfig?.timeoutMs,
      });
    },
  };
}

function buildRuntimeHandlersFromEnv(): S02WorkerHandlers {
  const accountAlias = process.env['CREDIT_GUARD_ACCOUNT_ALIAS'] ?? '';
  const expectedAwsAccountId = process.env['CREDIT_GUARD_EXPECTED_ACCOUNT_ID'] ?? '';
  const region = process.env['CREDIT_GUARD_REGION'] ?? '';
  const tableName = process.env['CREDIT_GUARD_RESPONSE_TABLE'] ?? '';
  const mutationsEnabled = process.env['CREDIT_GUARD_MUTATIONS_ENABLED'] === 'true';
  const allowedMutationArn = process.env['CREDIT_GUARD_ALLOWED_MUTATION_ARN'] ?? '';
  const mutationsArmedUntilUtc = process.env['CREDIT_GUARD_MUTATIONS_ARMED_UNTIL_UTC'] ?? '';
  const expectedIssuer = process.env['CREDIT_GUARD_AUTH_ISSUER'] ?? '';
  const expectedAudience = process.env['CREDIT_GUARD_AUTH_AUDIENCE'] ?? '';
  const trustApiGatewayAuthorizer = process.env['CREDIT_GUARD_TRUST_APIGW_AUTH'] === 'true';
  const queueBaseUrl = process.env['CREDIT_GUARD_SQS_BASE_URL'] ?? '';

  if (!accountAlias || !/^\d{12}$/.test(expectedAwsAccountId) || !region || !tableName) {
    throw new Error(
      'Missing required runtime scope env vars: CREDIT_GUARD_ACCOUNT_ALIAS, CREDIT_GUARD_EXPECTED_ACCOUNT_ID, CREDIT_GUARD_REGION, CREDIT_GUARD_RESPONSE_TABLE',
    );
  }

  const store = createAwsSdkDynamoDbResponseStore({
    tableName,
    region,
    expectedAwsAccountId,
  });
  const lambdaClient = createAwsSdkLambdaConcurrencyControlClient({
    region,
    expectedAwsAccountId,
    maxWriteAttempts: 1,
  });
  const callbackClient = createAwsSdkStepFunctionsCallbackClient({
    region,
    expectedAwsAccountId,
  });
  const metricsClient = createAwsSdkCloudWatchClient({
    region,
    expectedAwsAccountId,
  });
  const lambdaConfigClient = createAwsSdkLambdaConfigClient({
    region,
    expectedAwsAccountId,
  });
  const sqsClient = createAwsSdkSqsQueueHealthClient({
    region,
    expectedAwsAccountId,
  });

  return createS02WorkerHandlers({
    store,
    lambdaClient,
    callbackClient,
    authConfig: {
      expectedIssuer,
      expectedAudience,
      trustApiGatewayAuthorizer,
    },
    serviceClock: () => new Date().toISOString(),
    accountAlias,
    expectedAwsAccountId,
    region,
    mutationsEnabled,
    allowedMutationArn,
    mutationsArmedUntilUtc,
    investigatorConfig: {
      bedrockEnabled: process.env['CREDIT_GUARD_BEDROCK_ENABLED'] === 'true',
      bedrockModelId: process.env['CREDIT_GUARD_BEDROCK_MODEL_ID'],
      defaultResourceId: process.env['CREDIT_GUARD_TARGET_RESOURCE_ID'],
      defaultFunctionName: process.env['CREDIT_GUARD_TARGET_FUNCTION_NAME'],
      defaultPriceVersion: process.env['CREDIT_GUARD_PRICE_VERSION'],
    },
    telemetryClients: {
      metricsClient,
      lambdaConfigClient,
      sqsClient,
      queueUrlResolver: queueBaseUrl
        ? (queueName: string) => `${queueBaseUrl.replace(/\/$/, '')}/${queueName}`
        : undefined,
    },
  });
}

let cachedRuntimeHandlers: S02WorkerHandlers | null = null;
function getRuntimeHandlers(): S02WorkerHandlers {
  if (!cachedRuntimeHandlers) {
    cachedRuntimeHandlers = buildRuntimeHandlersFromEnv();
  }
  return cachedRuntimeHandlers;
}

export async function initCallbackHandler(
  event: Parameters<S02WorkerHandlers['initCallbackHandler']>[0],
) {
  return getRuntimeHandlers().initCallbackHandler(event);
}
export async function approvalEndpointHandler(
  event: Parameters<S02WorkerHandlers['approvalEndpointHandler']>[0],
) {
  return getRuntimeHandlers().approvalEndpointHandler(event);
}
export async function retryOutboxDeliveryHandler(
  event: Parameters<S02WorkerHandlers['retryOutboxDeliveryHandler']>[0],
) {
  return getRuntimeHandlers().retryOutboxDeliveryHandler(event);
}
export async function consumeAndLockHandler(
  event: Parameters<S02WorkerHandlers['consumeAndLockHandler']>[0],
) {
  return getRuntimeHandlers().consumeAndLockHandler(event);
}
export async function executeCapHandler(
  event: Parameters<S02WorkerHandlers['executeCapHandler']>[0],
) {
  return getRuntimeHandlers().executeCapHandler(event);
}
export async function recoverAmbiguousHandler(
  event: Parameters<S02WorkerHandlers['recoverAmbiguousHandler']>[0],
) {
  return getRuntimeHandlers().recoverAmbiguousHandler(event);
}
export async function verifyFollowUpHandler(
  event: Parameters<S02WorkerHandlers['verifyFollowUpHandler']>[0],
) {
  return getRuntimeHandlers().verifyFollowUpHandler(event);
}
export async function executeUndoHandler(
  event: Parameters<S02WorkerHandlers['executeUndoHandler']>[0],
) {
  return getRuntimeHandlers().executeUndoHandler(event);
}
export async function scheduledInvestigatorHandler(
  event: Parameters<S02WorkerHandlers['scheduledInvestigatorHandler']>[0],
) {
  return getRuntimeHandlers().scheduledInvestigatorHandler(event);
}
