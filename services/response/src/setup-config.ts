import {
  parseFunding,
  parsePriceCatalog,
  parseResponseControlState,
  parseWorkloadIntent,
  AuthenticatedActorSchema,
  SCHEMA_VERSION_V1,
  type AuthenticatedActor,
  type Funding,
} from '@credit-guard/contracts';
import { DEFAULT_POLICY_VERSION } from '@credit-guard/estimator';
import { buildDefaultCedarPolicySet } from './cedar-policy.js';
import type { BootstrapConfigDocument } from './config-bootstrap.js';

/**
 * One-command setup (FR-01/FR-02): turns live, read-only facts about the
 * operator's chosen Lambda into a trusted bootstrap document. Everything starts
 * in Ask mode with dry-run ON; nothing here arms mutations.
 */

export interface LiveTargetFacts {
  readonly account: string;
  readonly region: string;
  readonly observedAtUtc: string;
  readonly configuration: {
    readonly FunctionName: string;
    readonly FunctionArn: string;
    readonly Architectures?: readonly string[];
    readonly State?: string;
    readonly LastUpdateStatus?: string;
    readonly RevisionId?: string;
    readonly LastModified?: string;
    readonly MemorySize: number;
  };
  /** Prior reserved concurrency: null when absent. */
  readonly reservedConcurrency: number | null;
  /** SQS event source, when the function is queue-triggered. */
  readonly queue: {
    readonly queueName: string;
    readonly visible: number;
    readonly inFlight: number;
    /** ApproximateAgeOfOldestMessage, required when the queue is not empty. */
    readonly oldestAgeSeconds: number | null;
    readonly observedAtUtc: string;
  } | null;
  readonly eventSourceTypes: readonly string[];
  /** Trailing usage from CloudWatch (Sum over the window). Null values mean unknown. */
  readonly baselineWindow: {
    readonly hours: number;
    readonly invocations: number | null;
    readonly durationMs: number | null;
  };
  /** Free Tier GetAccountPlanState output, or null for Paid / unavailable. */
  readonly freePlan: {
    readonly remainingCreditsUsd: string;
    readonly expiresAtUtc: string;
  } | null;
}

export interface SetupConfigOptions {
  readonly accountAlias: string;
  readonly tableName: string;
  readonly priceCatalog: unknown;
  readonly monthlyBudgetUsd?: number | null;
  readonly existingActors?: readonly unknown[];
  readonly newActor?: AuthenticatedActor | null;
  readonly updatedBy: string;
  /**
   * opted-in: actions allowed after approval; unmanaged: monitor and alert only;
   * protected: never acted on. Defaults to opted-in for the primary target.
   */
  readonly protectionStatus?: 'opted-in' | 'unmanaged' | 'protected';
}

const lambdaRate = (catalog: ReturnType<typeof parsePriceCatalog>, meter: string): number => {
  const rate = catalog.rates.find((r) => r.meter === meter);
  if (!rate) throw new Error(`Price catalog is missing ${meter}`);
  return Number(rate.ratePerUnitDivisorUsd) / rate.unitDivisor;
};

export function deriveTriggerType(facts: Pick<LiveTargetFacts, 'queue' | 'eventSourceTypes'>) {
  // Only SQS changes the response (backlog warning); other triggers are recorded as unknown.
  return facts.queue ? ('sqs' as const) : ('unknown' as const);
}

/** Learned baseline: trailing average usage. Unknown usage refuses setup rather than guessing zero. */
export function deriveBaseline(
  facts: Pick<LiveTargetFacts, 'baselineWindow' | 'configuration'>,
  catalog: ReturnType<typeof parsePriceCatalog>,
) {
  const { hours, invocations, durationMs } = facts.baselineWindow;
  if (invocations === null || durationMs === null || !(hours > 0)) {
    throw new Error('Baseline usage is unknown; CloudWatch Lambda metrics are required for setup');
  }
  const requestsPerHour = invocations / hours;
  const gbSecondsPerHour = (durationMs / 1000) * (facts.configuration.MemorySize / 1024) / hours;
  const hourly = requestsPerHour * lambdaRate(catalog, 'lambda-requests') + gbSecondsPerHour * lambdaRate(catalog, 'lambda-duration');
  return {
    expectedRequestsPerHour: Number(requestsPerHour.toFixed(4)),
    expectedGbSecondsPerHour: Number(gbSecondsPerHour.toFixed(6)),
    expectedHourlyCostUsd: hourly.toFixed(10),
  };
}

export function buildSetupBootstrapDocument(facts: LiveTargetFacts, options: SetupConfigOptions): BootstrapConfigDocument {
  const c = facts.configuration;
  const expectedArn = `arn:aws:lambda:${facts.region}:${facts.account}:function:${c.FunctionName}`;
  if (!/^\d{12}$/.test(facts.account) || c.FunctionArn !== expectedArn) {
    throw new Error('Target function does not belong to the expected account and region');
  }
  if ((c.Architectures?.[0] ?? 'x86_64') !== 'x86_64') throw new Error('v1 setup supports x86_64 Lambda functions only');
  if (c.State !== 'Active' || c.LastUpdateStatus !== 'Successful' || !c.RevisionId) {
    throw new Error('Target function is not Active with a successful last update');
  }
  if (facts.reservedConcurrency !== null && (!Number.isSafeInteger(facts.reservedConcurrency) || facts.reservedConcurrency < 0)) {
    throw new Error('Unverified reserved concurrency');
  }
  const queued = facts.queue ? facts.queue.visible + facts.queue.inFlight : 0;
  if (facts.queue && queued > 0 && facts.queue.oldestAgeSeconds === null) {
    throw new Error('Queue has a backlog but its oldest-message age is unknown');
  }
  const catalog = parsePriceCatalog(options.priceCatalog);
  const observedAtUtc = new Date(facts.observedAtUtc).toISOString();
  const resourceId = `lambda:${c.FunctionName}`;
  const baseline = deriveBaseline(facts, catalog);
  const perInvocation =
    lambdaRate(catalog, 'lambda-requests') + lambdaRate(catalog, 'lambda-duration') * (c.MemorySize / 1024) * 0.5;
  const floor = Math.max(perInvocation, Number(baseline.expectedHourlyCostUsd) * 0.25).toFixed(10);
  const triggerType = deriveTriggerType(facts);
  const protectionStatus = options.protectionStatus ?? 'opted-in';

  const intent = parseWorkloadIntent({
    schemaVersion: SCHEMA_VERSION_V1,
    intentRevision: 1,
    accountAlias: options.accountAlias,
    region: facts.region,
    resourceId,
    service: 'aws-lambda',
    protectionStatus,
    protectedWindows: [],
    plannedWorkWindows: [],
    optedInActions: protectionStatus === 'opted-in' ? ['set-lambda-concurrency-cap'] : [],
    triggerType,
    currentConfig: {
      reservedConcurrentExecutions: facts.reservedConcurrency,
      configVersion: c.RevisionId,
      observedAtUtc,
      lastModifiedUtc: c.LastModified ? new Date(c.LastModified).toISOString() : null,
      maxAgeSeconds: 300,
    },
    baseline,
    impactThreshold: { minSpikeMultiplier: 2, minHourlyIncreaseUsd: floor, minHorizonImpactUsd: floor },
    proposedCapConcurrency: 0,
    queueSnapshot: facts.queue
      ? {
          queueName: facts.queue.queueName,
          queuedItems: queued,
          oldestItemAgeSeconds: queued === 0 ? 0 : Math.round(facts.queue.oldestAgeSeconds ?? 0),
          arrivalRatePerMinute: 0,
          observedAtUtc: new Date(facts.queue.observedAtUtc).toISOString(),
          maxAgeSeconds: 300,
        }
      : null,
    updatedBy: options.updatedBy,
    updatedAtUtc: observedAtUtc,
  });

  // Must equal the version the detector stamps on proposals (and so on approvals):
  // the executor refuses an approval whose policyVersion differs from the trusted control.
  const policyVersion = DEFAULT_POLICY_VERSION;
  const controlState = parseResponseControlState({
    schemaVersion: SCHEMA_VERSION_V1,
    accountAlias: options.accountAlias,
    expectedAwsAccountId: facts.account,
    region: facts.region,
    resourceId,
    protectionStatus,
    globalPause: false,
    dryRun: true,
    emergencyBrakeEnabled: false,
    policyVersion,
    standingPolicies: [],
    cedarPolicySet: buildDefaultCedarPolicySet({
      policyVersion,
      accountAlias: options.accountAlias,
      region: facts.region,
      resourceId,
      maxConcurrencyCap: 2,
    }),
    updatedAtUtc: observedAtUtc,
  });

  let funding: Funding;
  if (facts.freePlan) {
    funding = parseFunding({
      schemaVersion: SCHEMA_VERSION_V1,
      fundingId: `${options.accountAlias}-free-tier-live`,
      accountAlias: options.accountAlias,
      accountMode: 'free',
      currency: 'USD',
      source: 'aws-freetier-api',
      isManualInput: false,
      availableCreditsUsd: facts.freePlan.remainingCreditsUsd,
      creditsObservedAtUtc: observedAtUtc,
      maxSnapshotAgeSeconds: 3600,
      billingWatermarkUtc: null,
      watermarkOverlapKnown: false,
      planExpiresAtUtc: new Date(facts.freePlan.expiresAtUtc).toISOString(),
      eligibleServices: ['aws-lambda'],
      eventReserve: null,
    });
  } else {
    if (options.monthlyBudgetUsd === undefined || options.monthlyBudgetUsd === null || !(options.monthlyBudgetUsd > 0)) {
      throw new Error('Paid account: pass --monthly-budget <USD> (Free-plan state was not available)');
    }
    const now = new Date(observedAtUtc);
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    funding = parseFunding({
      schemaVersion: SCHEMA_VERSION_V1,
      fundingId: `${options.accountAlias}-paid-manual`,
      accountAlias: options.accountAlias,
      accountMode: 'paid',
      currency: 'USD',
      source: 'manual-owner-input',
      isManualInput: true,
      budgetPeriod: { startUtc: start.toISOString(), endUtc: end.toISOString() },
      budgetLimitUsd: options.monthlyBudgetUsd.toFixed(2),
      // Billed amount is known only at the period start; the forecaster labels the gap.
      billedToDateUsd: '0',
      billingWatermarkUtc: start.toISOString(),
      maxWatermarkAgeSeconds: 32 * 86_400,
      creditLots: [],
      eventReserve: null,
    });
  }

  // Preserve already-registered operators; replace an entry with the same actorId.
  const actors = new Map<string, AuthenticatedActor>();
  for (const raw of options.existingActors ?? []) {
    const a = AuthenticatedActorSchema.parse(raw);
    if (a.accountAlias === options.accountAlias && a.expectedAwsAccountId === facts.account) actors.set(a.actorId, a);
  }
  if (options.newActor) actors.set(options.newActor.actorId, AuthenticatedActorSchema.parse(options.newActor));

  return {
    tableName: options.tableName,
    region: facts.region,
    expectedAwsAccountId: facts.account,
    controlState,
    intent,
    priceCatalog: catalog,
    funding,
    actors: [...actors.values()],
  };
}
