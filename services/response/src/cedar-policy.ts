import {
  CedarDecisionSchema,
  CedarPolicySetSchema,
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

  // Permit condition checks
  if (statement.requireDryRunFalse && req.dryRun) {
    return false;
  }
  if (req.globalPause) {
    return false;
  }
  if (
    req.protectionStatus !== 'opted-in' ||
    req.inProtectedWindow ||
    !req.optedIn
  ) {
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
 * Default-deny Cedar policy evaluator (`Forbid` always overrides `Permit`).
 * Missing policy set, mismatched policy version, paused state, protected targets,
 * dry-run mode, or an expired/revoked/broadened standing policy fail closed (`deny`).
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
    parsedPolicySet = CedarPolicySetSchema.parse(req.policySet);
  } catch {
    return CedarDecisionSchema.parse({
      decision: 'deny',
      policyVersion: req.policyVersion,
      matchedPermitStatements: [],
      matchedForbidStatements: [],
      reasons: ['Cedar fail-closed: policy set failed schema validation.'],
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
    if (!statementMatchesScope(statement, req)) {
      continue;
    }
    if (!evaluateStatementCondition(statement, req)) {
      continue;
    }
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
