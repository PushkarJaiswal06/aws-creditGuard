import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  DescribeExecutionCommand,
  GetExecutionHistoryCommand,
  SendTaskFailureCommand,
  SendTaskSuccessCommand,
  SFNClient,
  StartExecutionCommand,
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
  computeExpectedProposalDigest,
  computeExpectedUndoDigest,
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
  type StepFunctionsExecutionStarter,
} from './scheduled-investigation.js';
import type { SnsPublishClient } from './policy-and-notifications.js';
import { createAwsSdkSnsPublishClient } from './sns-client.js';
import { createAwsSdkCognitoAdminUserMfaClient } from './cognito-mfa-client.js';
import {
  DEFAULT_ACTION_MAX_AUTH_AGE_SECONDS,
  extractCognitoUserPoolIdFromIssuer,
  hasClaimLevelMfaSignal,
  resolveVerifiedMfaAssurance,
  type CognitoAdminUserMfaClient,
  type UnresolvedSessionClaimsCandidate,
} from './mfa-assurance.js';
import { prepareInvestigatorProposalForWorkflow } from './workflow.js';

export type CallbackDeliveryStatus =
  | 'delivered'
  | 'rejected'
  | 'timed-out'
  | 'aborted'
  | 'pending'
  | 'unknown';

export const MAX_MUTATION_ARMING_WINDOW_MS = 60 * 60 * 1000;

/**
 * Enforces the exact-ARN allow-list, max-60-minute mutation arming boundary.
 * Fails closed whenever any required field is absent, malformed, mismatched,
 * future-issued, longer than 60 minutes, or expired at execution/undo time.
 */
export function isMutationArmingWindowValid(params: {
  readonly allowedMutationArn?: string;
  readonly mutationsArmedAtUtc?: string;
  readonly mutationsArmedUntilUtc?: string;
  readonly targetArn: string;
  readonly nowUtc: string;
}): boolean {
  if (!params.allowedMutationArn || !params.mutationsArmedAtUtc || !params.mutationsArmedUntilUtc) {
    return false;
  }
  // Comma-separated allow-list of exact, opted-in target ARNs (no wildcards).
  const allowed = params.allowedMutationArn.split(',').map((a) => a.trim()).filter(Boolean);
  if (allowed.some((a) => a.includes('*')) || !allowed.includes(params.targetArn)) {
    return false;
  }
  const armedAtParsed = UtcTimestampSchema.safeParse(params.mutationsArmedAtUtc);
  const armedUntilParsed = UtcTimestampSchema.safeParse(params.mutationsArmedUntilUtc);
  const nowParsed = UtcTimestampSchema.safeParse(params.nowUtc);
  if (!armedAtParsed.success || !armedUntilParsed.success || !nowParsed.success) {
    return false;
  }
  const armedAtMs = Date.parse(armedAtParsed.data);
  const armedUntilMs = Date.parse(armedUntilParsed.data);
  const nowMs = Date.parse(nowParsed.data);
  if (!Number.isFinite(armedAtMs) || !Number.isFinite(armedUntilMs) || !Number.isFinite(nowMs)) {
    return false;
  }
  if (armedUntilMs <= armedAtMs) {
    return false;
  }
  if (armedUntilMs - armedAtMs > MAX_MUTATION_ARMING_WINDOW_MS) {
    return false;
  }
  return nowMs >= armedAtMs && nowMs < armedUntilMs;
}

/**
 * Single callback serializer shared by both initial delivery and outbox retry
 * delivery so Step Functions ASL InputPaths match identically across restarts.
 */
export function serializeStepFunctionsCallbackPayload(
  input:
    | {
        readonly phase: 'execute';
        readonly executionId: string;
        readonly proposal: Proposal;
        readonly operationKey: string;
        readonly actorOrPolicyRef: string;
      }
    | {
        readonly phase: 'undo';
        readonly executionId: string;
        readonly undoRequest: UndoRequest;
      },
): string {
  if (input.phase === 'undo') {
    const validatedUndo = parseUndoRequest(input.undoRequest);
    if (computeExpectedUndoDigest(validatedUndo) !== validatedUndo.undoDigest) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'UndoDigestMismatch',
        'Cannot serialize undo callback: undoDigest does not match canonical undoRequest',
        [{ path: 'undoRequest.undoDigest', message: 'Canonical digest mismatch' }],
      );
    }
    if (validatedUndo.executionId !== input.executionId) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'UndoExecutionMismatch',
        'Cannot serialize undo callback: undoRequest executionId mismatch',
        [{ path: 'undoRequest.executionId', message: 'Execution binding mismatch' }],
      );
    }
    return JSON.stringify({
      undoAuthorized: true,
      executionId: input.executionId,
      undoRequest: validatedUndo,
    });
  }

  const validatedProposal = parseProposal(input.proposal);
  if (computeExpectedProposalDigest(validatedProposal) !== validatedProposal.proposalDigest) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'ProposalDigestMismatch',
      'Cannot serialize execute callback: proposalDigest does not match canonical proposal',
      [{ path: 'proposal.proposalDigest', message: 'Canonical digest mismatch' }],
    );
  }
  return JSON.stringify({
    executionId: input.executionId,
    proposal: validatedProposal,
    operationKey: input.operationKey,
    actorOrPolicyRef: input.actorOrPolicyRef,
  });
}

export interface StepFunctionsCallbackClient {
  sendTaskSuccess(input: { readonly taskToken: string; readonly output: string }): Promise<void>;
  sendTaskFailure(input: {
    readonly taskToken: string;
    readonly error: string;
    readonly cause: string;
  }): Promise<void>;
  /**
   * Authoritative execution-history check for crash recovery when AWS may have
   * accepted a callback before local persistence completed. Distinguishes
   * delivered, rejected, timed-out, aborted, pending, and unknown.
   */
  inspectCallbackDeliveryStatus?(input: {
    readonly executionId: string;
    readonly phase: 'execute' | 'undo';
    readonly expectedDecisionDigest?: string;
  }): Promise<CallbackDeliveryStatus>;
  /**
   * Legacy boolean wrapper kept for compatibility; prefers inspectCallbackDeliveryStatus.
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

  const inspectCallbackDeliveryStatus: NonNullable<
    StepFunctionsCallbackClient['inspectCallbackDeliveryStatus']
  > = async (input) => {
    const executionArn = input.executionId.startsWith('arn:aws:states:')
      ? input.executionId
      : params.stateMachineArn
        ? `${params.stateMachineArn.replace(':stateMachine:', ':execution:')}:${input.executionId}`
        : null;
    if (!executionArn) return 'unknown';
    try {
      return await executeScoped(async () => {
        const desc = await sdkClient.send(new DescribeExecutionCommand({ executionArn }));
        const allEvents: Array<Record<string, unknown>> = [];
        let nextToken: string | undefined;
        let pages = 0;
        do {
          const history = await sdkClient.send(
            new GetExecutionHistoryCommand({
              executionArn,
              maxResults: 100,
              reverseOrder: true,
              ...(nextToken ? { nextToken } : {}),
            }),
          );
          for (const ev of history.events ?? []) {
            allEvents.push(ev as unknown as Record<string, unknown>);
          }
          nextToken = history.nextToken;
          pages += 1;
        } while (nextToken && pages < 20);

        const stateName =
          input.phase === 'undo' ? 'AwaitingExplicitUndo' : 'WaitForApprovalCallback';

        // Sort ascending by numeric event id when present; otherwise reverse from reverseOrder
        const hasIds = allEvents.every((ev) => typeof ev['id'] === 'number');
        const chronological = hasIds
          ? [...allEvents].sort((a, b) => (a['id'] as number) - (b['id'] as number))
          : [...allEvents].reverse();

        let latestEnteredIdx = -1;
        for (let i = chronological.length - 1; i >= 0; i -= 1) {
          const ev = chronological[i]!;
          const enteredDetails = ev['stateEnteredEventDetails'] as { name?: string } | undefined;
          if (ev['type'] === 'TaskStateEntered' && enteredDetails?.name === stateName) {
            latestEnteredIdx = i;
            break;
          }
        }

        if (latestEnteredIdx >= 0) {
          const enteredEvent = chronological[latestEnteredIdx]!;
          const enteredId = typeof enteredEvent['id'] === 'number' ? (enteredEvent['id'] as number) : null;
          let matchedTerminal: CallbackDeliveryStatus | null = null;
          for (let i = latestEnteredIdx + 1; i < chronological.length; i += 1) {
            const ev = chronological[i]!;
            const evType = ev['type'];
            if (evType === 'TaskStateEntered') {
              // Moved on to a subsequent state; stop inspecting prior state window
              break;
            }
            if (enteredId !== null && typeof ev['id'] === 'number' && (ev['id'] as number) <= enteredId) {
              continue;
            }
            if (evType === 'TaskSucceeded') {
              if (input.expectedDecisionDigest) {
                const succeededDetails = ev['taskSucceededEventDetails'] as { output?: string } | undefined;
                if (
                  typeof succeededDetails?.output === 'string' &&
                  succeededDetails.output.includes(input.expectedDecisionDigest)
                ) {
                  matchedTerminal = 'delivered';
                  break;
                }
                if (typeof succeededDetails?.output === 'string' && succeededDetails.output.length > 0) {
                  // Output present for this wait attempt but digest disagrees -> unknown/mismatched
                  matchedTerminal = 'unknown';
                  break;
                }
              }
              matchedTerminal = 'delivered';
              break;
            }
            if (evType === 'TaskFailed') {
              matchedTerminal = 'rejected';
              break;
            }
            if (evType === 'TaskTimedOut') {
              matchedTerminal = 'timed-out';
              break;
            }
            if (evType === 'TaskStateAborted') {
              matchedTerminal = 'aborted';
              break;
            }
            if (evType === 'TaskStateExited') {
              const exitedDetails = ev['stateExitedEventDetails'] as { name?: string } | undefined;
              if (exitedDetails?.name === stateName) {
                matchedTerminal = 'delivered';
                break;
              }
            }
          }
          if (matchedTerminal) return matchedTerminal;
        }

        if (desc.status === 'TIMED_OUT') return 'timed-out';
        if (desc.status === 'ABORTED') return 'aborted';
        if (desc.status === 'FAILED') return 'rejected';
        if (desc.status === 'RUNNING') return 'pending';
        if (desc.status === 'SUCCEEDED') {
          return latestEnteredIdx >= 0 ? 'delivered' : 'unknown';
        }
        return 'unknown';
      });
    } catch {
      return 'unknown';
    }
  };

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
    inspectCallbackDeliveryStatus,
    async wasCallbackAlreadyAccepted(input) {
      return (await inspectCallbackDeliveryStatus(input)) === 'delivered';
    },
  };
}

export function createAwsSdkStepFunctionsExecutionStarter(params: {
  readonly region: string;
  readonly expectedAwsAccountId: string;
  readonly sdkClient?: SFNClient;
  readonly stsClientFactory?: StsCallerIdentityClientFactory;
}): StepFunctionsExecutionStarter {
  const region = parseWithBoundary('region', AwsRegionSchema, params.region);
  const expectedAwsAccountId = parseWithBoundary(
    'expectedAwsAccountId',
    AwsAccountIdSchema,
    params.expectedAwsAccountId,
  );
  const sdkClient = params.sdkClient ?? new SFNClient({ region, maxAttempts: 2 });
  const executeScoped = createSdkScopeExecutor({
    sdkClient: sdkClient as unknown as { readonly config: Record<string, unknown> },
    clientName: 'StepFunctionsExecutionStarter',
    expectedRegion: region,
    expectedAwsAccountId,
    maxAttempts: 2,
    stsClientFactory: params.stsClientFactory,
  });

  return {
    async startExecution(input) {
      return executeScoped(async () => {
        const res = await sdkClient.send(
          new StartExecutionCommand({
            stateMachineArn: input.stateMachineArn,
            name: input.name,
            input: input.input,
          }),
        );
        if (!res.executionArn) {
          throw new Error('Step Functions StartExecution returned no executionArn');
        }
        return { executionArn: res.executionArn };
      });
    },
    async describeExecutionInput(input) {
      return executeScoped(async () => {
        const desc = await sdkClient.send(
          new DescribeExecutionCommand({ executionArn: input.executionArn }),
        );
        return typeof desc.input === 'string' ? desc.input : null;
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

function parseVerifiedJwtClaimsCandidate(params: {
  readonly event: ApprovalHttpOrApiEvent;
  readonly authConfig: ServerJwtAuthConfig;
  readonly expectedAccountAlias: string;
  readonly expectedAwsAccountId: string;
}): UnresolvedSessionClaimsCandidate {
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
  const verifiedUsername =
    typeof rawClaims['username'] === 'string' && rawClaims['username'].trim()
      ? rawClaims['username'].trim()
      : typeof rawClaims['cognito:username'] === 'string' && rawClaims['cognito:username'].trim()
        ? rawClaims['cognito:username'].trim()
        : undefined;
  const rolesRaw = rawClaims['roles'] ?? rawClaims['cognito:groups'];
  const roles = parseClaimList(rolesRaw);
  const amrRaw = rawClaims['amr'] ?? rawClaims['cognito:amr'];
  const amr = parseClaimList(amrRaw);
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

  return {
    issuer: String(rawClaims['iss']),
    subjectId: sub,
    ...(verifiedUsername !== undefined ? { username: verifiedUsername } : {}),
    accountAlias: String(rawClaims['account_alias'] ?? params.expectedAccountAlias),
    expectedAwsAccountId: String(
      rawClaims['aws_account_id'] ?? params.expectedAwsAccountId,
    ),
    roles,
    authTimeUtc: new Date(authTimeSec * 1000).toISOString(),
    expiresAtUtc: new Date(expSec * 1000).toISOString(),
    amr: normalizedAmr,
    tokenId: String(rawClaims['jti'] ?? ''),
  };
}

/**
 * Verifies an HS256 JWT signature, `iss`, `aud`, `exp`, `nbf`, and `amr` claims,
 * or extracts Cognito/API Gateway HTTP API JWT authorizer claims when explicitly trusted.
 * Remains strictly claim-based (sync): rejects empty `amr`.
 * For Cognito tokens without `amr`, both the dashboard and approval worker must call
 * `resolveAuthenticatedSessionClaims(...)` instead.
 */
export function verifyInboundIdentityClaims(params: {
  readonly event: ApprovalHttpOrApiEvent;
  readonly authConfig: ServerJwtAuthConfig;
  readonly expectedAccountAlias: string;
  readonly expectedAwsAccountId: string;
}): VerifiedSessionClaims {
  const candidate = parseVerifiedJwtClaimsCandidate(params);
  return parseWithBoundary('VerifiedSessionClaims', VerifiedSessionClaimsSchema, {
    schemaVersion: SCHEMA_VERSION_V1,
    ...candidate,
    ...(hasClaimLevelMfaSignal(candidate.amr) ? { mfaAssurance: 'claim-amr' as const } : {}),
  });
}

/**
 * Single shared identity + MFA-assurance resolver used by BOTH the dashboard server
 * and the deployed approval Lambda worker.
 * - Verifies JWT signature/authorizer boundary, `iss`, `aud`/`client_id`, `exp`, and `auth_time` recency.
 * - Accepts claim-level `amr` (`claim-amr`) OR pool-scoped read-only `AdminGetUser` TOTP verification
 *   (`pool-required-totp`) using `username` taken ONLY from verified JWT claims.
 * - Never fabricates `amr` and fails closed on every error.
 */
export async function resolveAuthenticatedSessionClaims(params: {
  readonly event: ApprovalHttpOrApiEvent;
  readonly authConfig: ServerJwtAuthConfig;
  readonly expectedAccountAlias: string;
  readonly expectedAwsAccountId: string;
  readonly serviceClock: () => string;
  readonly maxAuthAgeSeconds?: number;
  readonly cognitoUserPoolId?: string;
  readonly cognitoMfaClient?: CognitoAdminUserMfaClient;
}): Promise<VerifiedSessionClaims> {
  const candidate = parseVerifiedJwtClaimsCandidate(params);
  const resolved = await resolveVerifiedMfaAssurance({
    candidate,
    serviceClock: params.serviceClock,
    maxAuthAgeSeconds: params.maxAuthAgeSeconds,
    cognitoUserPoolId: params.cognitoUserPoolId,
    cognitoMfaClient: params.cognitoMfaClient,
  });
  return resolved.claims;
}

/**
 * API Gateway HTTP API JWT authorizers flatten array claims into a single
 * string such as "[credit-guard:approver credit-guard:undo-operator]".
 * Accept real arrays, that bracketed space-separated form, and comma lists.
 */
export function parseClaimList(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(String).map((s) => s.trim()).filter(Boolean);
  if (typeof raw !== 'string') return [];
  let text = raw.trim();
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1);
  return text
    .split(/[\s,]+/)
    .map((s) => s.replace(/^"|"$/g, '').trim())
    .filter(Boolean);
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
    claims.mfaAssurance === 'pool-required-totp' || hasClaimLevelMfaSignal(claims.amr);
  if (!mfaSatisfied) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'MfaRequired',
      'Verified session claims lack MFA authentication method reference (amr) or pool-required-totp assurance',
      [{ path: 'amr', message: 'MFA assurance required' }],
    );
  }
  const mfaAssurance =
    claims.mfaAssurance ?? (hasClaimLevelMfaSignal(claims.amr) ? 'claim-amr' : undefined);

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
    ...(mfaAssurance ? { mfaAssurance } : {}),
  });
}

export interface S02WorkerDependencies {
  readonly store: DynamoDbResponseStore;
  readonly lambdaClient: LambdaConcurrencyControlClient;
  readonly callbackClient: StepFunctionsCallbackClient;
  readonly authConfig: ServerJwtAuthConfig;
  readonly cognitoUserPoolId?: string;
  readonly cognitoMfaClient?: CognitoAdminUserMfaClient;
  readonly maxActionAuthAgeSeconds?: number;
  readonly serviceClock: () => string;
  readonly accountAlias: string;
  readonly expectedAwsAccountId: string;
  readonly region: string;
  readonly mutationsEnabled: boolean;
  readonly allowedMutationArn?: string;
  readonly mutationsArmedAtUtc?: string;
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
    readonly stateMachineArn?: string;
    readonly executionStarter?: StepFunctionsExecutionStarter;
    readonly notification?: {
      readonly snsClient: SnsPublishClient;
      readonly topicArn: string;
      readonly approvalApiUrl: string;
    };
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
  }): Promise<ScheduledScopedInvestigationResult & { readonly fleet?: readonly FleetTargetOutcome[] }>;
}

/** At most this many Lambda targets are swept per scheduled run (bounded cost and duration). */
export const MAX_FLEET_TARGETS_PER_SWEEP = 20;

export interface FleetTargetOutcome {
  readonly resourceId: string;
  readonly status: string;
  readonly incidentId: string | null;
  readonly proposalId: string | null;
  readonly deduped: boolean;
  readonly error: string | null;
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
      const claims = await resolveAuthenticatedSessionClaims({
        event: rawEvent,
        authConfig: deps.authConfig,
        expectedAccountAlias: deps.accountAlias,
        expectedAwsAccountId: deps.expectedAwsAccountId,
        serviceClock: deps.serviceClock,
        maxAuthAgeSeconds: deps.maxActionAuthAgeSeconds ?? DEFAULT_ACTION_MAX_AUTH_AGE_SECONDS,
        cognitoUserPoolId: deps.cognitoUserPoolId,
        cognitoMfaClient: deps.cognitoMfaClient,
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
        if (computeExpectedUndoDigest(boundUndo) !== boundUndo.undoDigest) {
          return {
            accepted: false,
            outcome: 'denied-digest-mismatch',
            operationKey: null,
            outboxId: null,
            callbackDelivered: false,
          };
        }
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
          boundUndoRequest: boundUndo,
        };
        await deps.store.putOutboxItemIfAbsent(undoOutbox);
        let callbackDelivered = false;
        let persistedAck = false;
        try {
          await deps.callbackClient.sendTaskSuccess({
            taskToken: privateCallback.taskToken,
            output: serializeStepFunctionsCallbackPayload({
              phase: 'undo',
              executionId: event.executionId,
              undoRequest: boundUndo,
            }),
          });
          callbackDelivered = true;
          await deps.store.consumePrivateCallbackRecordConditionally({
            executionId: event.executionId,
            phase: 'undo',
            expectedVersion: privateCallback.version,
          });
          await deps.store.markOutboxDeliveredConditionally(undoOutboxId, 1, nowUtc);
          persistedAck = true;
        } catch {
          persistedAck = false;
        }
        return {
          accepted: true,
          outcome:
            callbackDelivered && persistedAck
              ? 'undo-callback-delivered'
              : callbackDelivered
                ? 'undo-reconciliation-pending'
                : 'undo-delivery-pending',
          operationKey: null,
          outboxId: undoOutboxId,
          callbackDelivered: callbackDelivered && persistedAck,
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
              output: serializeStepFunctionsCallbackPayload({
                phase: 'execute',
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

        // Authoritative recovery check: distinguish delivered, rejected, timed-out, aborted, pending, unknown
        let deliveryStatus: CallbackDeliveryStatus = privateCallback.consumed ? 'delivered' : 'pending';
        if (!privateCallback.consumed) {
          if (deps.callbackClient.inspectCallbackDeliveryStatus) {
            try {
              deliveryStatus = await deps.callbackClient.inspectCallbackDeliveryStatus({
                executionId: item.executionId,
                phase,
                expectedDecisionDigest: item.proposalDigest,
              });
            } catch {
              deliveryStatus = 'unknown';
            }
          } else if (deps.callbackClient.wasCallbackAlreadyAccepted) {
            try {
              const accepted = await deps.callbackClient.wasCallbackAlreadyAccepted({
                executionId: item.executionId,
                phase,
              });
              deliveryStatus = accepted ? 'delivered' : 'pending';
            } catch {
              deliveryStatus = 'unknown';
            }
          }
        }

        // Never blindly resend or falsely reconcile when Step Functions status is unknown
        if (deliveryStatus === 'unknown') {
          continue;
        }

        if (deliveryStatus === 'rejected' || deliveryStatus === 'timed-out' || deliveryStatus === 'aborted') {
          let deadLettered = false;
          try {
            await deps.store.recordOutboxAttemptFailureConditionally({
              outboxId: item.outboxId,
              expectedVersion: item.version,
              errorMessage: `Step Functions callback wait ended as '${deliveryStatus}'`,
              deadLetter: true,
            });
            deadLettered = true;
          } catch {
            deadLettered = false;
          }
          if (deadLettered && !privateCallback.consumed) {
            await deps.store
              .consumePrivateCallbackRecordConditionally({
                executionId: item.executionId,
                phase,
                expectedVersion: privateCallback.version,
              })
              .catch(() => undefined);
          }
          if (deadLettered) deadLetteredCount += 1;
          continue;
        }

        if (privateCallback.consumed || deliveryStatus === 'delivered') {
          let callbackConsumed = privateCallback.consumed;
          if (!callbackConsumed) {
            try {
              await deps.store.consumePrivateCallbackRecordConditionally({
                executionId: item.executionId,
                phase,
                expectedVersion: privateCallback.version,
              });
              callbackConsumed = true;
            } catch {
              // Do NOT report reconciliation unless conditional persistence succeeded
              continue;
            }
          }
          try {
            await deps.store.markOutboxDeliveredConditionally(item.outboxId, item.version, nowUtc);
            if (callbackConsumed) {
              reconciledCount += 1;
            }
          } catch {
            // Conditional outbox update failed; leave for next sweep without inflating reconciledCount
          }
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
            if (!item.boundProposal) {
              throw new Error('InvalidPayload: missing durable boundProposal for approve retry');
            }
            const approval = await deps.store.getApproval(item.proposalId);
            if (!approval?.actorId) {
              throw new Error('InvalidPayload: missing durable actorId for approve retry');
            }
            await deps.callbackClient.sendTaskSuccess({
              taskToken: privateCallback.taskToken,
              output: serializeStepFunctionsCallbackPayload({
                phase: 'execute',
                executionId: item.executionId,
                proposal: item.boundProposal,
                operationKey: item.operationKey,
                actorOrPolicyRef: approval.actorId,
              }),
            });
          } else if (item.decision === 'undo') {
            if (!item.boundUndoRequest) {
              throw new Error('InvalidPayload: missing durable boundUndoRequest for undo retry');
            }
            if (item.boundUndoRequest.undoDigest !== item.proposalDigest) {
              throw new Error('InvalidPayload: boundUndoRequest digest disagrees with outbox digest');
            }
            if (!item.boundUndoRequest.actor?.actorId) {
              throw new Error('InvalidPayload: boundUndoRequest missing authenticated actor');
            }
            await deps.callbackClient.sendTaskSuccess({
              taskToken: privateCallback.taskToken,
              output: serializeStepFunctionsCallbackPayload({
                phase: 'undo',
                executionId: item.executionId,
                undoRequest: item.boundUndoRequest,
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
          const isPermanentErr =
            errName === 'InvalidToken' ||
            errName === 'TaskTimedOut' ||
            msg.startsWith('InvalidPayload:') ||
            errName === 'ContractValidationError';
          const deadLetter = isPermanentErr || claimedItem.attemptCount + 1 >= maxAttempts;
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
          await deps.store.markOutboxDeliveredConditionally(
            claimedItem.outboxId,
            claimedItem.version,
            nowUtc,
          );
          deliveredCount += 1;
        } catch {
          continue;
        }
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
      const armingWindowValid = isMutationArmingWindowValid({
        allowedMutationArn: deps.allowedMutationArn,
        mutationsArmedAtUtc: deps.mutationsArmedAtUtc,
        mutationsArmedUntilUtc: deps.mutationsArmedUntilUtc,
        targetArn,
        nowUtc,
      });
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

      // Finding 6: Scoped pre-action baseline keyed by operationKey (strictly non-overlapping).
      // First checks operation-bound baseline slot; falls back only to samples ending at or before op.createdAtUtc
      // so retries never mistake a prior post-action sample for baseline.
      let preTelemetry = deps.store.getPreActionTelemetryBaseline
        ? await deps.store.getPreActionTelemetryBaseline({
            accountAlias: op.accountAlias,
            region: op.region,
            resourceId: op.resourceId,
            operationKey: event.operationKey,
          })
        : null;
      if (!preTelemetry) {
        preTelemetry = deps.store.getLatestLiveTelemetrySampleBefore
          ? await deps.store.getLatestLiveTelemetrySampleBefore({
              accountAlias: op.accountAlias,
              region: op.region,
              resourceId: op.resourceId,
              beforeUtc: op.createdAtUtc,
            })
          : await deps.store.getLatestLiveTelemetrySample(
              op.accountAlias,
              op.region,
              op.resourceId,
            );
        if (preTelemetry && Date.parse(preTelemetry.windowEndUtc) > Date.parse(op.createdAtUtc)) {
          preTelemetry = null;
        }
        if (preTelemetry && deps.store.putPreActionTelemetryBaseline) {
          await deps.store.putPreActionTelemetryBaseline(event.operationKey, preTelemetry);
        }
      }

      const postWindowStartUtc = op.updatedAtUtc;
      const postWindowSettled = Date.parse(nowUtc) > Date.parse(postWindowStartUtc);
      const live = postWindowSettled
        ? await collectLiveFollowUpTelemetry({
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
            windowEndUtc: nowUtc,
            serviceClock: deps.serviceClock,
            persistTelemetrySample: false,
          })
        : { provenance: 'aws-live' as const, telemetrySample: null, queueSample: null, warnings: ['Post-action window has not elapsed yet'] };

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
      const armingWindowValid = isMutationArmingWindowValid({
        allowedMutationArn: deps.allowedMutationArn,
        mutationsArmedAtUtc: deps.mutationsArmedAtUtc,
        mutationsArmedUntilUtc: deps.mutationsArmedUntilUtc,
        targetArn,
        nowUtc,
      });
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
      const primaryResourceId = event?.resourceId ?? deps.investigatorConfig?.defaultResourceId;
      const primaryFunctionName = event?.functionName ?? deps.investigatorConfig?.defaultFunctionName;
      // Fleet mode: a scheduled sweep (no explicit target) also covers every
      // target in the trusted fleet registry written by setup.
      const fleet =
        !event?.resourceId && deps.store.getTrustedFleetRegistry
          ? await deps.store.getTrustedFleetRegistry(deps.accountAlias, deps.region)
          : null;
      const targets: { resourceId: string; functionName: string }[] = [];
      if (primaryResourceId && primaryFunctionName) {
        targets.push({ resourceId: primaryResourceId, functionName: primaryFunctionName });
      }
      for (const t of fleet?.targets ?? []) {
        if (targets.length >= MAX_FLEET_TARGETS_PER_SWEEP) break;
        if (!targets.some((x) => x.resourceId === t.resourceId)) targets.push(t);
      }
      if (targets.length === 0) {
        throw new ContractValidationError(
          'INVALID_CONTRACT',
          'MissingScheduledTargetConfig',
          'scheduledInvestigatorHandler requires configured target resourceId and functionName.',
          [{ path: 'resourceId', message: 'Target configuration required' }],
        );
      }
      const telemetry = deps.telemetryClients;
      const runTarget = async (resourceId: string, functionName: string) => {
      const trustedControls = await deps.store.getTrustedControlState(
        deps.accountAlias,
        deps.region,
        resourceId,
      );
      // Derive execution mode from fresh trusted controls; event cannot turn dryRun: true into false.
      const effectiveDryRun = trustedControls
        ? trustedControls.dryRun || (event?.dryRun ?? false)
        : true;
      return runScheduledScopedInvestigation({
        store: deps.store,
        metricsClient: telemetry.metricsClient,
        lambdaConfigClient: telemetry.lambdaConfigClient,
        accountAlias: deps.accountAlias,
        expectedAwsAccountId: deps.expectedAwsAccountId,
        region: deps.region,
        resourceId,
        functionName,
        funding: event?.funding,
        priceCatalog: event?.priceCatalog ?? telemetry.priceCatalog,
        priceVersion:
          event?.priceVersion ?? deps.investigatorConfig?.defaultPriceVersion ?? 'lambda-rates-v1.0.0',
        queryWindow,
        forecastHorizon,
        dryRun: effectiveDryRun,
        serviceClock: deps.serviceClock,
        bedrockEnabled: deps.investigatorConfig?.bedrockEnabled,
        bedrockModelId: deps.investigatorConfig?.bedrockModelId,
        model: deps.investigatorConfig?.model,
        timeoutMs: deps.investigatorConfig?.timeoutMs,
        executionStarter: deps.investigatorConfig?.executionStarter,
        stateMachineArn: deps.investigatorConfig?.stateMachineArn,
        notification: deps.investigatorConfig?.notification,
        ...(telemetry.sqsClient && telemetry.queueUrlResolver
          ? {
              queueTelemetry: {
                sqsClient: telemetry.sqsClient,
                queueUrlResolver: telemetry.queueUrlResolver,
              },
            }
          : {}),
      });
      };

      const outcomes: FleetTargetOutcome[] = [];
      let primary: ScheduledScopedInvestigationResult | null = null;
      let primaryError: unknown = null;
      for (const [index, t] of targets.entries()) {
        try {
          const result = await runTarget(t.resourceId, t.functionName);
          if (index === 0) primary = result;
          outcomes.push({
            resourceId: t.resourceId,
            status: result.revision.status,
            incidentId: result.revision.incidentId,
            proposalId: result.revision.proposal?.proposalId ?? null,
            deduped: result.deduped,
            error: null,
          });
        } catch (err) {
          if (index === 0) primaryError = err;
          outcomes.push({
            resourceId: t.resourceId,
            status: 'error',
            incidentId: null,
            proposalId: null,
            deduped: false,
            error: (err instanceof Error ? err.message : String(err)).slice(0, 240),
          });
        }
      }
      if (!primary) throw primaryError;
      return fleet ? { ...primary, fleet: outcomes } : primary;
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
  const mutationsArmedAtUtc = process.env['CREDIT_GUARD_MUTATIONS_ARMED_AT_UTC'] ?? '';
  const mutationsArmedUntilUtc = process.env['CREDIT_GUARD_MUTATIONS_ARMED_UNTIL_UTC'] ?? '';
  const expectedIssuer = process.env['CREDIT_GUARD_AUTH_ISSUER'] ?? '';
  const expectedAudience = process.env['CREDIT_GUARD_AUTH_AUDIENCE'] ?? '';
  const trustApiGatewayAuthorizer = process.env['CREDIT_GUARD_TRUST_APIGW_AUTH'] === 'true';
  const cognitoUserPoolId =
    process.env['CREDIT_GUARD_COGNITO_USER_POOL_ID'] ||
    extractCognitoUserPoolIdFromIssuer(expectedIssuer, region) ||
    '';
  const queueBaseUrl = process.env['CREDIT_GUARD_SQS_BASE_URL'] ?? '';
  const stateMachineArn = process.env['CREDIT_GUARD_STATE_MACHINE_ARN'] ?? '';
  const topicArn = process.env['CREDIT_GUARD_OPERATOR_TOPIC_ARN'] ?? '';
  const approvalApiUrl = process.env['CREDIT_GUARD_APPROVAL_API_URL'] ?? '';
  const dashboardBaseUrl = process.env['CREDIT_GUARD_DASHBOARD_URL'] ?? '';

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
    ...(stateMachineArn ? { stateMachineArn } : {}),
  });
  const executionStarter = stateMachineArn
    ? createAwsSdkStepFunctionsExecutionStarter({
        region,
        expectedAwsAccountId,
      })
    : undefined;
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
    ...(cognitoUserPoolId
      ? {
          cognitoUserPoolId,
          cognitoMfaClient: createAwsSdkCognitoAdminUserMfaClient({
            region,
            expectedAwsAccountId,
            userPoolId: cognitoUserPoolId,
          }),
        }
      : {}),
    serviceClock: () => new Date().toISOString(),
    accountAlias,
    expectedAwsAccountId,
    region,
    mutationsEnabled,
    allowedMutationArn,
    mutationsArmedAtUtc,
    mutationsArmedUntilUtc,
    investigatorConfig: {
      bedrockEnabled: process.env['CREDIT_GUARD_BEDROCK_ENABLED'] === 'true',
      bedrockModelId: process.env['CREDIT_GUARD_BEDROCK_MODEL_ID'],
      defaultResourceId: process.env['CREDIT_GUARD_TARGET_RESOURCE_ID'],
      defaultFunctionName: process.env['CREDIT_GUARD_TARGET_FUNCTION_NAME'],
      defaultPriceVersion: process.env['CREDIT_GUARD_PRICE_VERSION'],
      ...(stateMachineArn && executionStarter ? { stateMachineArn, executionStarter } : {}),
      ...(topicArn && approvalApiUrl ? {
        notification: {
          snsClient: createAwsSdkSnsPublishClient({ region, expectedAwsAccountId, topicArn }),
          topicArn,
          approvalApiUrl,
          ...(dashboardBaseUrl ? { dashboardBaseUrl } : {}),
        },
      } : {}),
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
  try {
    return await getRuntimeHandlers().approvalEndpointHandler(event);
  } catch (err) {
    // Refusals (identity, role, expiry, digest) are expected outcomes: answer 403 with a
    // safe reason instead of an opaque 500. Anything else stays a server error.
    const refusal = toApprovalRefusalResponse(err);
    if (refusal) return refusal;
    throw err;
  }
}

export function toApprovalRefusalResponse(err: unknown) {
  if (!(err instanceof ContractValidationError)) return null;
  return {
    statusCode: 403,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      accepted: false,
      outcome: `denied-${err.schemaName}`,
      error: `Refused: ${err.message}`,
    }),
  };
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
