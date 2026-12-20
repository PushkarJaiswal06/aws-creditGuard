import { describe, expect, it } from 'vitest';
import { DEFAULT_POLICY_VERSION, PRICE_CATALOG_V1 } from '@credit-guard/estimator';
import { buildSetupBootstrapDocument, validateBootstrapConfiguration, type LiveTargetFacts } from '@credit-guard/response';

// FR-01/FR-02 one-command setup: live facts -> trusted bootstrap, Ask mode + dry-run.
const ACCOUNT = '111122223333';
const facts = (o: Partial<LiveTargetFacts> = {}): LiveTargetFacts => ({
  account: ACCOUNT,
  region: 'us-east-1',
  observedAtUtc: '2026-12-20T04:00:00Z',
  configuration: {
    FunctionName: 'clip-processor',
    FunctionArn: `arn:aws:lambda:us-east-1:${ACCOUNT}:function:clip-processor`,
    Architectures: ['x86_64'],
    State: 'Active',
    LastUpdateStatus: 'Successful',
    RevisionId: 'rev-1',
    LastModified: '2026-12-19T10:00:00.000+0000',
    MemorySize: 1024,
  },
  reservedConcurrency: null,
  queue: { queueName: 'clips', visible: 0, inFlight: 0, oldestAgeSeconds: null, observedAtUtc: '2026-12-20T04:00:00Z' },
  eventSourceTypes: ['sqs'],
  baselineWindow: { hours: 168, invocations: 16800, durationMs: 16800 * 2000 },
  freePlan: { remainingCreditsUsd: '120.50', expiresAtUtc: '2027-03-14T00:00:00Z' },
  ...o,
});
const options = {
  accountAlias: 'demo',
  tableName: 'credit-guard-response-demo',
  priceCatalog: PRICE_CATALOG_V1,
  updatedBy: 'setup-guard',
};

describe('One-command setup bootstrap document', () => {
  it('learns the baseline from trailing CloudWatch usage and starts in dry-run Ask mode', () => {
    const doc = buildSetupBootstrapDocument(facts(), options);
    expect(doc.intent.baseline.expectedRequestsPerHour).toBe(100);
    // 100 req/h x 2 s x 1 GB = 200 GB-s/h
    expect(doc.intent.baseline.expectedGbSecondsPerHour).toBe(200);
    expect(Number(doc.intent.baseline.expectedHourlyCostUsd)).toBeGreaterThan(0);
    expect(doc.intent.triggerType).toBe('sqs');
    expect(doc.intent.queueSnapshot).toMatchObject({ queueName: 'clips', queuedItems: 0, oldestItemAgeSeconds: 0 });
    expect(doc.controlState.dryRun).toBe(true);
    expect(doc.funding.accountMode).toBe('free');
    expect(doc.intent.resourceId).toBe('lambda:clip-processor');
  });

  it('writes the policy version that proposals and approvals carry (live regression, Dec 20)', () => {
    // A mismatch made the executor refuse a real MFA approval with denied-digest-mismatch (A04).
    const doc = buildSetupBootstrapDocument(facts(), options);
    expect(doc.controlState.policyVersion).toBe(DEFAULT_POLICY_VERSION);
  });

  it('uses a manual monthly budget for Paid accounts and refuses without one', () => {
    expect(() => buildSetupBootstrapDocument(facts({ freePlan: null }), options)).toThrow(/monthly-budget/);
    const doc = buildSetupBootstrapDocument(facts({ freePlan: null }), { ...options, monthlyBudgetUsd: 25 });
    expect(doc.funding).toMatchObject({ accountMode: 'paid', budgetLimitUsd: '25.00', isManualInput: true });
  });

  it('refuses unknown usage, wrong account, arm64, or a backlog without age', () => {
    expect(() => buildSetupBootstrapDocument(facts({ baselineWindow: { hours: 168, invocations: null, durationMs: 0 } }), options)).toThrow(/Baseline/);
    expect(() =>
      buildSetupBootstrapDocument(
        facts({ configuration: { ...facts().configuration, FunctionArn: 'arn:aws:lambda:us-east-1:999999999999:function:clip-processor' } }),
        options,
      ),
    ).toThrow(/account/);
    expect(() => buildSetupBootstrapDocument(facts({ configuration: { ...facts().configuration, Architectures: ['arm64'] } }), options)).toThrow(/x86_64/);
    expect(() =>
      buildSetupBootstrapDocument(facts({ queue: { queueName: 'clips', visible: 3, inFlight: 0, oldestAgeSeconds: null, observedAtUtc: '2026-12-20T04:00:00Z' } }), options),
    ).toThrow(/age/);
  });

  it('preserves existing operators for the same scope and adds the new one', () => {
    const actor = (id: string, alias = 'demo') => ({
      actorId: id,
      actorType: 'human-operator' as const,
      accountAlias: alias,
      expectedAwsAccountId: ACCOUNT,
      roles: ['credit-guard:approver'],
      authenticatedAtUtc: '2026-12-20T03:00:00Z',
      sessionExpiresAtUtc: '2026-12-21T03:00:00Z',
      mfaVerified: true,
    });
    const doc = buildSetupBootstrapDocument(facts(), {
      ...options,
      existingActors: [actor('op-1'), actor('other', 'another-alias')],
      newActor: actor('op-2'),
    });
    expect(doc.actors!.map((a) => a.actorId).sort()).toEqual(['op-1', 'op-2']);
  });

  it('produces a document the bootstrap validator accepts', () => {
    const doc = buildSetupBootstrapDocument(facts(), options);
    expect(() => validateBootstrapConfiguration(doc)).not.toThrow();
  });
});
