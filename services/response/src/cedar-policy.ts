import * as cedar from '@cedar-policy/cedar-wasm/nodejs';
import {
  AccountAliasSchema,
  AwsRegionSchema,
  CedarDecisionSchema,
  CedarPolicySetSchema,
  NonEmptyIdSchema,
  StandingPolicySchema,
  type CedarDecision,
  type CedarPolicySet,
  type CedarPolicyStatement,
  type ProtectionStatus,
  type StandingPolicy,
} from '@credit-guard/contracts';

export interface CedarEvaluationRequest {
  readonly policySet: CedarPolicySet | null | undefined;
  readonly principalType: 'human-operator' | 'standing-policy-automation';
  readonly action: 'set-lambda-concurrency-cap' | 'undo-lambda-concurrency-cap';
  readonly accountAlias: string;
  readonly region: string;
  readonly resourceId: string;
  readonly policyVersion: string;
  readonly dryRun: boolean;
  readonly globalPause: boolean;
  readonly emergencyBrakeEnabled: boolean;
  readonly protectionStatus: ProtectionStatus;
  readonly inProtectedWindow: boolean;
  readonly optedIn: boolean;
  readonly requestedConcurrency: number | null;
  readonly standingPolicy?: StandingPolicy | null;
  readonly evaluatedAtUtc: string;
}

const CONTEXT_ATTRIBUTES_SCHEMA = {
  type: 'Record' as const,
  attributes: {
    accountAlias: { type: 'String' as const, required: true },
    region: { type: 'String' as const, required: true },
    resourceId: { type: 'String' as const, required: true },
    policyVersion: { type: 'String' as const, required: true },
    dryRun: { type: 'Boolean' as const, required: true },
    globalPause: { type: 'Boolean' as const, required: true },
    emergencyBrakeEnabled: { type: 'Boolean' as const, required: true },
    protectionStatus: { type: 'String' as const, required: true },
    inProtectedWindow: { type: 'Boolean' as const, required: true },
    optedIn: { type: 'Boolean' as const, required: true },
    requestedConcurrency: { type: 'Long' as const, required: true },
  },
};

export const CREDIT_GUARD_CEDAR_SCHEMA_V1 = {
  CreditGuard: {
    entityTypes: {
      Operator: {},
      StandingAutomation: {},
      LambdaTarget: {},
    },
    actions: {
      'set-lambda-concurrency-cap': {
        appliesTo: {
          principalTypes: ['Operator', 'StandingAutomation'],
          resourceTypes: ['LambdaTarget'],
          context: CONTEXT_ATTRIBUTES_SCHEMA,
        },
      },
      'undo-lambda-concurrency-cap': {
        appliesTo: {
          principalTypes: ['Operator', 'StandingAutomation'],
          resourceTypes: ['LambdaTarget'],
          context: CONTEXT_ATTRIBUTES_SCHEMA,
        },
      },
    },
  },
} satisfies cedar.SchemaJson<string>;

export class CedarPolicyEngineError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'CedarPolicyEngineError';
  }
}

/**
 * Parses and strictly validates Cedar policy text using the official `@cedar-policy/cedar-wasm`
 * engine against `CREDIT_GUARD_CEDAR_SCHEMA_V1`. Fails closed on any parse or schema error.
 */
export function compileCedarPolicyText(
  policyText: string,
  schema: cedar.SchemaJson<string> = CREDIT_GUARD_CEDAR_SCHEMA_V1,
): { readonly valid: true; readonly policyCount: number } {
  if (typeof policyText !== 'string' || policyText.trim().length === 0) {
    throw new CedarPolicyEngineError('Cedar policy text must be a non-empty string');
  }
  const policies: cedar.PolicySet = { staticPolicies: policyText };
  const parseAns = cedar.checkParsePolicySet(policies);
  if (parseAns.type === 'failure') {
    throw new CedarPolicyEngineError(
      `Cedar parse failure: ${parseAns.errors.map((e) => e.message).join('; ')}`,
    );
  }
  const valAns = cedar.validate({
    validationSettings: { mode: 'strict' },
    schema,
    policies,
  });
  if (valAns.type === 'failure') {
    throw new CedarPolicyEngineError(
      `Cedar validator failure: ${valAns.errors.map((e) => e.message).join('; ')}`,
    );
  }
  if (valAns.validationErrors.length > 0) {
    throw new CedarPolicyEngineError(
      `Cedar schema validation errors: ${valAns.validationErrors.map((e) => e.error.message).join('; ')}`,
    );
  }
  const statementCount = (policyText.match(/\b(permit|forbid)\s*\(/g) ?? []).length;
  return { valid: true, policyCount: statementCount };
}

export function buildDefaultCedarPoliciesText(params: {
  readonly policyVersion: string;
  readonly accountAlias: string;
  readonly region: string;
  readonly resourceId: string;
  readonly maxConcurrencyCap?: number;
}): string {
  const maxCap = params.maxConcurrencyCap ?? 100;
  return `
@id("forbid-global-pause")
forbid (principal, action in [CreditGuard::Action::"set-lambda-concurrency-cap", CreditGuard::Action::"undo-lambda-concurrency-cap"], resource is CreditGuard::LambdaTarget)
when { context.globalPause == true };

@id("forbid-dry-run")
forbid (principal, action in [CreditGuard::Action::"set-lambda-concurrency-cap", CreditGuard::Action::"undo-lambda-concurrency-cap"], resource is CreditGuard::LambdaTarget)
when { context.dryRun == true };

@id("forbid-protected-status")
forbid (principal, action in [CreditGuard::Action::"set-lambda-concurrency-cap", CreditGuard::Action::"undo-lambda-concurrency-cap"], resource is CreditGuard::LambdaTarget)
when { context.protectionStatus != "opted-in" };

@id("forbid-protected-window")
forbid (principal, action in [CreditGuard::Action::"set-lambda-concurrency-cap", CreditGuard::Action::"undo-lambda-concurrency-cap"], resource is CreditGuard::LambdaTarget)
when { context.inProtectedWindow == true };

@id("forbid-unopted-action")
forbid (principal, action in [CreditGuard::Action::"set-lambda-concurrency-cap", CreditGuard::Action::"undo-lambda-concurrency-cap"], resource is CreditGuard::LambdaTarget)
when { context.optedIn == false };

@id("permit-operator-cap")
permit (principal is CreditGuard::Operator, action == CreditGuard::Action::"set-lambda-concurrency-cap", resource is CreditGuard::LambdaTarget)
when { context.accountAlias == "${params.accountAlias}" && context.region == "${params.region}" && context.resourceId == "${params.resourceId}" && context.policyVersion == "${params.policyVersion}" && context.requestedConcurrency >= 0 && context.requestedConcurrency <= ${maxCap} };

@id("permit-operator-undo")
permit (principal is CreditGuard::Operator, action == CreditGuard::Action::"undo-lambda-concurrency-cap", resource is CreditGuard::LambdaTarget)
when { context.accountAlias == "${params.accountAlias}" && context.region == "${params.region}" && context.resourceId == "${params.resourceId}" && context.policyVersion == "${params.policyVersion}" };

@id("permit-standing-cap")
permit (principal is CreditGuard::StandingAutomation, action == CreditGuard::Action::"set-lambda-concurrency-cap", resource is CreditGuard::LambdaTarget)
when { context.accountAlias == "${params.accountAlias}" && context.region == "${params.region}" && context.resourceId == "${params.resourceId}" && context.policyVersion == "${params.policyVersion}" && context.emergencyBrakeEnabled == true && context.requestedConcurrency >= 0 && context.requestedConcurrency <= ${maxCap} };
`.trim();
}

/**
 * Evaluates Cedar policies using the official `@cedar-policy/cedar-wasm` engine with strict
 * schema validation. Fails closed (`deny`) on parse/validation errors, engine errors, or `forbid`.
 */
export function evaluateCedarTextPolicies(params: {
  readonly policyText: string;
  readonly request: CedarEvaluationRequest;
  readonly schema?: cedar.SchemaJson<string>;
}): CedarDecision {
  const schema = params.schema ?? CREDIT_GUARD_CEDAR_SCHEMA_V1;
  try {
    AccountAliasSchema.parse(params.request.accountAlias);
    AwsRegionSchema.parse(params.request.region);
    NonEmptyIdSchema.parse(params.request.resourceId);
    NonEmptyIdSchema.parse(params.request.policyVersion);

    compileCedarPolicyText(params.policyText, schema);

    const principalType =
      params.request.principalType === 'human-operator'
        ? 'CreditGuard::Operator'
        : 'CreditGuard::StandingAutomation';
    const principalId =
      params.request.principalType === 'human-operator' ? 'operator' : 'standing-automation';

    const authCall: cedar.AuthorizationCall = {
      principal: { type: principalType, id: principalId },
      action: { type: 'CreditGuard::Action', id: params.request.action },
      resource: { type: 'CreditGuard::LambdaTarget', id: params.request.resourceId },
      context: {
        accountAlias: params.request.accountAlias,
        region: params.request.region,
        resourceId: params.request.resourceId,
        policyVersion: params.request.policyVersion,
        dryRun: params.request.dryRun,
        globalPause: params.request.globalPause,
        emergencyBrakeEnabled: params.request.emergencyBrakeEnabled,
        protectionStatus: params.request.protectionStatus,
        inProtectedWindow: params.request.inProtectedWindow,
        optedIn: params.request.optedIn,
        // -1 represents null/absent concurrency for undo restoration in Cedar Long context
        requestedConcurrency: params.request.requestedConcurrency ?? -1,
      },
      schema,
      policies: { staticPolicies: params.policyText },
      entities: [
        { uid: { type: principalType, id: principalId }, attrs: {}, parents: [] },
        {
          uid: { type: 'CreditGuard::LambdaTarget', id: params.request.resourceId },
          attrs: {},
          parents: [],
        },
      ],
    };

    const answer = cedar.isAuthorized(authCall);
    if (answer.type === 'failure') {
      return CedarDecisionSchema.parse({
        decision: 'deny',
        policyVersion: params.request.policyVersion,
        matchedPermitStatements: [],
        matchedForbidStatements: ['cedar-engine-error'],
        reasons: [`Cedar authorization error: ${answer.errors.map((e) => e.message).join('; ')}`],
      });
    }

    if (answer.response.diagnostics.errors.length > 0) {
      return CedarDecisionSchema.parse({
        decision: 'deny',
        policyVersion: params.request.policyVersion,
        matchedPermitStatements: [],
        matchedForbidStatements: ['cedar-runtime-diagnostic-error'],
        reasons: answer.response.diagnostics.errors.map(
          (e) => `Cedar diagnostic error in '${e.policyId}': ${e.error.message}`,
        ),
      });
    }

    if (answer.response.decision === 'allow') {
      return CedarDecisionSchema.parse({
        decision: 'permit',
        policyVersion: params.request.policyVersion,
        matchedPermitStatements: answer.response.diagnostics.reason,
        matchedForbidStatements: [],
        reasons: [
          `Cedar WASM engine allowed via: ${answer.response.diagnostics.reason.join(', ')}.`,
        ],
      });
    }

    const forbidIds = answer.response.diagnostics.reason;
    return CedarDecisionSchema.parse({
      decision: 'deny',
      policyVersion: params.request.policyVersion,
      matchedPermitStatements: [],
      matchedForbidStatements: forbidIds,
      reasons:
        forbidIds.length > 0
          ? forbidIds.map((id) => `Cedar WASM forbid '${id}' denied request.`)
          : ['Cedar WASM default-deny: no permit policy satisfied request context.'],
    });
  } catch (err) {
    return CedarDecisionSchema.parse({
      decision: 'deny',
      policyVersion: params.request.policyVersion || 'invalid',
      matchedPermitStatements: [],
      matchedForbidStatements: ['cedar-engine-error'],
      reasons: [
        `Cedar fail-closed engine error: ${err instanceof Error ? err.message : String(err)}`,
      ],
    });
  }
}

function statementMatchesScope(
  statement: CedarPolicyStatement,
  req: CedarEvaluationRequest,
): boolean {
  if (statement.principalType !== 'any' && statement.principalType !== req.principalType) {
    return false;
  }
  if (!statement.actions.includes(req.action)) {
    return false;
  }
  if (statement.accountAlias !== undefined && statement.accountAlias !== req.accountAlias) {
    return false;
  }
  if (statement.region !== undefined && statement.region !== req.region) {
    return false;
  }
  if (statement.resourceId !== undefined && statement.resourceId !== req.resourceId) {
    return false;
  }
  return true;
}

function evaluateStatementCondition(
  statement: CedarPolicyStatement,
  req: CedarEvaluationRequest,
): boolean {
  if (statement.effect === 'forbid') {
    if (statement.forbidWhenPaused && req.globalPause) {
      return true;
    }
    if (
      statement.forbidWhenProtected &&
      (req.protectionStatus === 'protected' ||
        req.protectionStatus === 'guard-infrastructure' ||
        req.protectionStatus === 'unmanaged' ||
        req.inProtectedWindow ||
        !req.optedIn)
    ) {
      return true;
    }
    return false;
  }

  if (statement.requireDryRunFalse && req.dryRun) {
    return false;
  }
  if (req.globalPause) {
    return false;
  }
  if (req.protectionStatus !== 'opted-in' || req.inProtectedWindow || !req.optedIn) {
    return false;
  }
  if (req.requestedConcurrency !== null) {
    if (
      statement.minConcurrencyCap !== undefined &&
      req.requestedConcurrency < statement.minConcurrencyCap
    ) {
      return false;
    }
    if (
      statement.maxConcurrencyCap !== undefined &&
      req.requestedConcurrency > statement.maxConcurrencyCap
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Evaluates Cedar policy sets AND cross-verifies every permit decision through the
 * official `@cedar-policy/cedar-wasm` engine against `CREDIT_GUARD_CEDAR_SCHEMA_V1`.
 */
export function evaluateCedarPolicy(req: CedarEvaluationRequest): CedarDecision {
  if (!req.policySet || !req.evaluatedAtUtc) {
    return CedarDecisionSchema.parse({
      decision: 'deny',
      policyVersion: req.policyVersion,
      matchedPermitStatements: [],
      matchedForbidStatements: [],
      reasons: ['Cedar fail-closed: policy set or evaluation context is missing.'],
    });
  }

  let parsedPolicySet: CedarPolicySet;
  try {
    AccountAliasSchema.parse(req.accountAlias);
    AwsRegionSchema.parse(req.region);
    NonEmptyIdSchema.parse(req.resourceId);
    parsedPolicySet = CedarPolicySetSchema.parse(req.policySet);
  } catch {
    return CedarDecisionSchema.parse({
      decision: 'deny',
      policyVersion: req.policyVersion,
      matchedPermitStatements: [],
      matchedForbidStatements: ['cedar-schema-validation-error'],
      reasons: ['Cedar fail-closed: policy set or entity context failed schema validation.'],
    });
  }

  if (parsedPolicySet.policyVersion !== req.policyVersion) {
    return CedarDecisionSchema.parse({
      decision: 'deny',
      policyVersion: parsedPolicySet.policyVersion,
      matchedPermitStatements: [],
      matchedForbidStatements: [],
      reasons: [
        `Cedar deny: proposal policyVersion '${req.policyVersion}' does not match active '${parsedPolicySet.policyVersion}'.`,
      ],
    });
  }

  if (req.principalType === 'standing-policy-automation') {
    if (!req.emergencyBrakeEnabled) {
      return CedarDecisionSchema.parse({
        decision: 'deny',
        policyVersion: parsedPolicySet.policyVersion,
        matchedPermitStatements: [],
        matchedForbidStatements: ['emergency-brake-disabled'],
        reasons: ['Cedar deny (A02/A08): emergency brake is disabled for standing policy automation.'],
      });
    }
    if (!req.standingPolicy) {
      return CedarDecisionSchema.parse({
        decision: 'deny',
        policyVersion: parsedPolicySet.policyVersion,
        matchedPermitStatements: [],
        matchedForbidStatements: ['missing-standing-policy'],
        reasons: ['Cedar deny (A08): standing policy execution attempted without accepted narrow policy context.'],
      });
    }
    const standing = StandingPolicySchema.parse(req.standingPolicy);
    if (standing.revoked) {
      return CedarDecisionSchema.parse({
        decision: 'deny',
        policyVersion: parsedPolicySet.policyVersion,
        matchedPermitStatements: [],
        matchedForbidStatements: ['standing-policy-revoked'],
        reasons: [`Cedar deny (A08): standing policy '${standing.standingPolicyId}' was revoked.`],
      });
    }
    if (Date.parse(req.evaluatedAtUtc) >= Date.parse(standing.expiresAtUtc)) {
      return CedarDecisionSchema.parse({
        decision: 'deny',
        policyVersion: parsedPolicySet.policyVersion,
        matchedPermitStatements: [],
        matchedForbidStatements: ['standing-policy-expired'],
        reasons: [
          `Cedar deny (A08): standing policy '${standing.standingPolicyId}' expired at ${standing.expiresAtUtc}.`,
        ],
      });
    }
    if (
      standing.accountAlias !== req.accountAlias ||
      standing.region !== req.region ||
      standing.resourceId !== req.resourceId ||
      standing.action !== req.action
    ) {
      return CedarDecisionSchema.parse({
        decision: 'deny',
        policyVersion: parsedPolicySet.policyVersion,
        matchedPermitStatements: [],
        matchedForbidStatements: ['standing-policy-scope-mismatch'],
        reasons: [
          `Cedar deny (A08): standing policy '${standing.standingPolicyId}' is scoped strictly to ${standing.accountAlias}/${standing.region}/${standing.resourceId}/${standing.action}.`,
        ],
      });
    }
    if (
      req.requestedConcurrency !== null &&
      (req.requestedConcurrency < standing.minConcurrencyCap ||
        req.requestedConcurrency > standing.maxConcurrencyCap)
    ) {
      return CedarDecisionSchema.parse({
        decision: 'deny',
        policyVersion: parsedPolicySet.policyVersion,
        matchedPermitStatements: [],
        matchedForbidStatements: ['standing-policy-cap-out-of-bounds'],
        reasons: [
          `Cedar deny (A08): requested concurrency ${req.requestedConcurrency} is outside narrow bounds [${standing.minConcurrencyCap}, ${standing.maxConcurrencyCap}].`,
        ],
      });
    }
  }

  const matchedForbidStatements: string[] = [];
  const matchedPermitStatements: string[] = [];
  const reasons: string[] = [];

  for (const statement of parsedPolicySet.statements) {
    if (!statementMatchesScope(statement, req)) continue;
    if (!evaluateStatementCondition(statement, req)) continue;
    if (statement.effect === 'forbid') {
      matchedForbidStatements.push(statement.statementId);
      reasons.push(`Cedar forbid '${statement.statementId}' matched.`);
    } else {
      matchedPermitStatements.push(statement.statementId);
    }
  }

  if (matchedForbidStatements.length > 0) {
    return CedarDecisionSchema.parse({
      decision: 'deny',
      policyVersion: parsedPolicySet.policyVersion,
      matchedPermitStatements,
      matchedForbidStatements,
      reasons,
    });
  }

  if (matchedPermitStatements.length === 0) {
    return CedarDecisionSchema.parse({
      decision: 'deny',
      policyVersion: parsedPolicySet.policyVersion,
      matchedPermitStatements: [],
      matchedForbidStatements: [],
      reasons: ['Cedar default-deny: no permit statement satisfied all scope and safety conditions.'],
    });
  }

  const cedarText = buildDefaultCedarPoliciesText({
    policyVersion: parsedPolicySet.policyVersion,
    accountAlias: req.accountAlias,
    region: req.region,
    resourceId: req.resourceId,
    maxConcurrencyCap: 100,
  });
  const wasmDecision = evaluateCedarTextPolicies({ policyText: cedarText, request: req });
  if (wasmDecision.decision !== 'permit') {
    return wasmDecision;
  }

  return CedarDecisionSchema.parse({
    decision: 'permit',
    policyVersion: parsedPolicySet.policyVersion,
    matchedPermitStatements,
    matchedForbidStatements: [],
    reasons: [`Cedar permit matched statements: ${matchedPermitStatements.join(', ')}.`],
  });
}

export function buildDefaultCedarPolicySet(params: {
  readonly policyVersion: string;
  readonly accountAlias: string;
  readonly region: string;
  readonly resourceId: string;
  readonly maxConcurrencyCap?: number;
}): CedarPolicySet {
  return CedarPolicySetSchema.parse({
    policySetId: `cedar-set-${params.accountAlias}-${params.resourceId}`,
    policyVersion: params.policyVersion,
    statements: [
      {
        statementId: 'forbid-global-pause',
        effect: 'forbid',
        principalType: 'any',
        actions: ['set-lambda-concurrency-cap', 'undo-lambda-concurrency-cap'],
        forbidWhenPaused: true,
      },
      {
        statementId: 'forbid-protected-workloads',
        effect: 'forbid',
        principalType: 'any',
        actions: ['set-lambda-concurrency-cap', 'undo-lambda-concurrency-cap'],
        forbidWhenProtected: true,
      },
      {
        statementId: 'permit-human-operator-scoped-cap',
        effect: 'permit',
        principalType: 'human-operator',
        actions: ['set-lambda-concurrency-cap'],
        accountAlias: params.accountAlias,
        region: params.region,
        resourceId: params.resourceId,
        requireDryRunFalse: true,
        minConcurrencyCap: 0,
        maxConcurrencyCap: params.maxConcurrencyCap ?? 100,
      },
      {
        statementId: 'permit-human-operator-scoped-undo',
        effect: 'permit',
        principalType: 'human-operator',
        actions: ['undo-lambda-concurrency-cap'],
        accountAlias: params.accountAlias,
        region: params.region,
        resourceId: params.resourceId,
        requireDryRunFalse: true,
      },
      {
        statementId: 'permit-standing-automation-scoped-cap',
        effect: 'permit',
        principalType: 'standing-policy-automation',
        actions: ['set-lambda-concurrency-cap'],
        accountAlias: params.accountAlias,
        region: params.region,
        resourceId: params.resourceId,
        requireDryRunFalse: true,
        minConcurrencyCap: 0,
        maxConcurrencyCap: params.maxConcurrencyCap ?? 20,
      },
    ],
  });
}

export function proposeStandingPolicyAfterCleanApprovals(params: {
  readonly cleanApprovalsCount: number;
  readonly standingPolicyId: string;
  readonly policyVersion: string;
  readonly accountAlias: string;
  readonly region: string;
  readonly resourceId: string;
  readonly minConcurrencyCap: number;
  readonly maxConcurrencyCap: number;
  readonly acceptedByActorId: string;
  readonly acceptedAtUtc: string;
  readonly expiresAtUtc: string;
}): StandingPolicy | null {
  if (params.cleanApprovalsCount < 3) {
    return null;
  }
  return StandingPolicySchema.parse({
    standingPolicyId: params.standingPolicyId,
    policyVersion: params.policyVersion,
    accountAlias: params.accountAlias,
    region: params.region,
    resourceId: params.resourceId,
    action: 'set-lambda-concurrency-cap',
    minConcurrencyCap: params.minConcurrencyCap,
    maxConcurrencyCap: params.maxConcurrencyCap,
    acceptedByActorId: params.acceptedByActorId,
    acceptedAtUtc: params.acceptedAtUtc,
    expiresAtUtc: params.expiresAtUtc,
    revoked: false,
    revokedAtUtc: null,
  });
}
