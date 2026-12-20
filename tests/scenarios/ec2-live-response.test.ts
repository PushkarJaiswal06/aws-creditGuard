import { describe, expect, it } from 'vitest';
import {
  SCHEMA_VERSION_V1,
  parseEc2PriceCatalog,
  type AuthenticatedActor,
} from '@credit-guard/contracts';
import {
  InMemoryDynamoDbResponseStore,
  decideEc2Case,
  ec2StateChangeInstanceId,
  evaluateEc2Cedar,
  executeEc2Start,
  executeEc2Stop,
  isEc2ArmingWindowOpen,
  routeScheduledInvestigatorEvent,
  runEc2Sweep,
  verifyAuditChain,
  type Ec2ActivityReader,
  type Ec2LiveClient,
  type Ec2PriceCatalogReader,
  type LiveEc2Instance,
  type S02WorkerHandlers,
} from '@credit-guard/response';

const alias = 'ec2-pilot';
const region = 'us-east-1';
const NOW = '2026-12-20T10:00:00Z';
const LATER = '2026-12-20T10:05:00Z';

function instance(overrides: Partial<LiveEc2Instance> = {}): LiveEc2Instance {
  return {
    instanceId: 'i-0123456789abcdef0',
    state: 'running',
    launchTimeUtc: '2026-12-20T08:00:00Z',
    instanceType: 't3.micro',
    operatingSystem: 'Linux',
    tenancy: 'shared',
    rootDeviceType: 'ebs',
    volumes: [{ volumeType: 'gp3', sizeGb: 8 }],
    volumesComplete: true,
    elasticIpCount: 0,
    stopProtectionEnabled: false,
    managedByGroup: false,
    isSpot: false,
    tags: { 'credit-guard:opt-in': 'true', Name: 'forgotten-dev-box' },
    ...overrides,
  };
}

class FakeEc2 implements Ec2LiveClient {
  public instances = new Map<string, LiveEc2Instance>();
  public stops: string[] = [];
  public starts: string[] = [];
  public stopError: Error | null = null;
  public afterStopState: LiveEc2Instance['state'] = 'stopped';
  constructor(list: LiveEc2Instance[]) {
    for (const i of list) this.instances.set(i.instanceId, i);
  }
  async listInstances() {
    return [...this.instances.values()];
  }
  async describeInstance(id: string) {
    return this.instances.get(id) ?? null;
  }
  async stopInstance(id: string) {
    this.stops.push(id);
    if (this.stopError) throw this.stopError;
    const cur = this.instances.get(id)!;
    this.instances.set(id, { ...cur, state: this.afterStopState });
    return { previousState: 'running', currentState: 'stopping' };
  }
  async startInstance(id: string) {
    this.starts.push(id);
    const cur = this.instances.get(id)!;
    this.instances.set(id, { ...cur, state: 'running' });
    return { previousState: 'stopped', currentState: 'pending' };
  }
}

const idleActivity = (cpu = 0.4): Ec2ActivityReader => ({
  async read() {
    return { averageCpuPercent: cpu, networkBytesTotal: 20_000, sampleCount: 4 };
  },
});

const prices: Ec2PriceCatalogReader = {
  async read({ nowUtc }) {
    const base = {
      schemaVersion: SCHEMA_VERSION_V1,
      priceVersion: 'ec2-live-test',
      service: 'aws-ec2' as const,
      region,
      currency: 'USD' as const,
      effectiveInterval: { startUtc: '2026-01-01T00:00:00Z', endUtc: '2027-06-01T00:00:00Z' },
      source: 'aws-price-list-api',
      roundingMode: 'HALF_UP' as const,
    };
    return parseEc2PriceCatalog({
      schemaVersion: SCHEMA_VERSION_V1,
      priceVersion: 'ec2-live-test',
      publishedAtUtc: nowUtc,
      currency: 'USD',
      rates: [
        {
          ...base,
          rateId: 'use1-t3-micro',
          sku: 'SKU1',
          meter: 'ec2-compute',
          unit: 'instance-hours',
          dimensions: { instanceType: 't3.micro', operatingSystem: 'Linux', tenancy: 'shared' },
          ratePerUnitUsd: '0.0104',
        },
        {
          ...base,
          rateId: 'use1-gp3',
          sku: 'SKU2',
          meter: 'ebs-storage',
          unit: 'gb-months',
          dimensions: { ebsVolumeType: 'gp3' },
          ratePerUnitUsd: '0.08',
        },
      ],
    });
  },
};

function actor(roles: string[] = ['credit-guard:approver', 'credit-guard:undo-operator']): AuthenticatedActor {
  return {
    actorId: 'operator-alpha',
    actorType: 'human-operator',
    accountAlias: alias,
    expectedAwsAccountId: '111122223333',
    roles,
    authenticatedAtUtc: '2026-12-20T09:58:00Z',
    sessionExpiresAtUtc: '2026-12-20T11:00:00Z',
    mfaVerified: true,
    mfaAssurance: 'pool-required-totp',
  } as AuthenticatedActor;
}

const armed = { ec2Armed: true, armedAtUtc: '2026-12-20T09:50:00Z', armedUntilUtc: '2026-12-20T10:40:00Z' };
const disarmed = { ec2Armed: false };
// The install's trusted control with the brake off and dry-run off (what the run sheet sets before an EC2 beat).
const openControl = async () => ({ globalPause: false, dryRun: false });

async function sweepOnce(store: InMemoryDynamoDbResponseStore, ec2: FakeEc2, notified: string[] = [], nowUtc = NOW, cpu = 0.4) {
  return runEc2Sweep({
    store,
    ec2,
    activity: idleActivity(cpu),
    prices,
    accountAlias: alias,
    region,
    nowUtc,
    notify: async (c) => {
      notified.push(c.caseId);
    },
  });
}

async function openCase(ec2: FakeEc2, store = new InMemoryDynamoDbResponseStore()) {
  const outcomes = await sweepOnce(store, ec2);
  const caseId = outcomes.find((o) => o.created)?.caseId;
  expect(caseId).toBeTruthy();
  const record = (await store.getEc2Case(alias, region, caseId!))!;
  return { store, record };
}

describe('EC2 forgotten-instance live path (R14-live, A-EC2)', () => {
  it('opens one Ask case for an idle opted-in instance, notifies once, and dedupes later sweeps', async () => {
    const ec2 = new FakeEc2([instance()]);
    const store = new InMemoryDynamoDbResponseStore();
    const notified: string[] = [];
    const first = await sweepOnce(store, ec2, notified);
    expect(first).toHaveLength(1);
    expect(first[0]!.assessmentStatus).toBe('awaiting-approval');
    expect(first[0]!.created).toBe(true);
    const second = await sweepOnce(store, ec2, notified, LATER);
    expect(second[0]!.created).toBe(false);
    expect(second[0]!.caseId).toBe(first[0]!.caseId);
    expect(notified).toHaveLength(1);
    const record = (await store.getEc2Case(alias, region, first[0]!.caseId!))!;
    expect(record.assessment.proposal!.action).toBe('stop-ec2-instance');
    // 12h * ($0.0104 compute) avoided; EBS residual continues
    expect(Number(record.assessment.proposal!.expectedEffects.estimatedAvoidableCostUsd.exactUsd)).toBeCloseTo(0.1248, 4);
    const views = await store.listEc2InventoryViews(alias, region);
    expect(views[0]!.runningHourlyUsd).toBeTruthy();
    expect(views[0]!.openCaseId).toBe(record.caseId);
    // The durable record never carries the raw instance id into the evidence summaries.
    expect(JSON.stringify(record.assessment.evidence)).not.toContain('i-0123456789abcdef0');
  });

  it('reports but never proposes for unmanaged, protected, managed-group, busy, young or instance-store instances', async () => {
    const cases: Array<[string, Partial<LiveEc2Instance>, number, string]> = [
      ['unmanaged', { tags: {} }, 0.4, 'open'],
      ['protected', { tags: { 'credit-guard:opt-in': 'true', 'credit-guard:protected': 'true' } }, 0.4, 'protected-preserved'],
      ['asg', { managedByGroup: true }, 0.4, 'open'],
      ['busy', {}, 42, 'below-threshold'],
      ['young', { launchTimeUtc: '2026-12-20T09:50:00Z' }, 0.4, 'open'],
      ['instance-store', { rootDeviceType: 'instance-store' }, 0.4, 'open'],
      ['stop-protected', { stopProtectionEnabled: true }, 0.4, 'open'],
      ['always-on', { tags: { 'credit-guard:opt-in': 'true', 'credit-guard:always-on': 'true' } }, 0.4, 'below-threshold'],
    ];
    for (const [label, overrides, cpu, status] of cases) {
      const store = new InMemoryDynamoDbResponseStore();
      const notified: string[] = [];
      const out = await sweepOnce(store, new FakeEc2([instance(overrides)]), notified, NOW, cpu);
      expect(out[0]!.assessmentStatus, label).toBe(status);
      expect(out[0]!.caseId, label).toBeNull();
      expect(notified, label).toHaveLength(0);
    }
  });

  it('binds approval to the exact digest, is single-use, refuses expired proposals and non-approvers', async () => {
    const ec2 = new FakeEc2([instance()]);
    const { store, record } = await openCase(ec2);
    const dispatched: string[] = [];
    const invokeExecutor = async (p: { ec2Action: string; caseId: string }) => {
      dispatched.push(`${p.ec2Action}:${p.caseId}`);
    };
    const digest = record.assessment.proposal!.proposalDigest;
    const base = { store, accountAlias: alias, region, nowUtc: LATER, invokeExecutor };

    const tampered = await decideEc2Case({ ...base, actor: actor(), request: { kind: 'ec2', action: 'approve', caseId: record.caseId, proposalDigest: 'f'.repeat(64) } });
    expect(tampered.outcome).toBe('denied-digest-mismatch');

    const notApprover = await decideEc2Case({ ...base, actor: actor(['credit-guard:viewer']), request: { kind: 'ec2', action: 'approve', caseId: record.caseId, proposalDigest: digest } });
    expect(notApprover.accepted).toBe(false);

    const ok = await decideEc2Case({ ...base, actor: actor(), request: { kind: 'ec2', action: 'approve', caseId: record.caseId, proposalDigest: digest } });
    expect(ok.accepted).toBe(true);
    expect(dispatched).toEqual([`stop:${record.caseId}`]);

    const replay = await decideEc2Case({ ...base, actor: actor(), request: { kind: 'ec2', action: 'approve', caseId: record.caseId, proposalDigest: digest } });
    expect(replay.outcome).toBe('denied-approval-already-consumed');
    expect(dispatched).toHaveLength(1);

    // Expired
    const second = await openCase(new FakeEc2([instance({ instanceId: 'i-0aaaaaaaaaaaaaaa1' })]));
    const late = await decideEc2Case({
      ...base,
      store: second.store,
      nowUtc: '2026-12-20T11:30:00Z',
      actor: actor(),
      request: { kind: 'ec2', action: 'approve', caseId: second.record.caseId, proposalDigest: second.record.assessment.proposal!.proposalDigest },
    });
    expect(late.outcome).toBe('denied-expired');
    expect((await second.store.getEc2Case(alias, region, second.record.caseId))!.status).toBe('expired');
  });

  it('records an approved stop as a dry-run refusal while disarmed and never calls StopInstances', async () => {
    const ec2 = new FakeEc2([instance()]);
    const { store, record } = await openCase(ec2);
    await decideEc2Case({ store, actor: actor(), accountAlias: alias, region, nowUtc: LATER, invokeExecutor: async () => {}, request: { kind: 'ec2', action: 'approve', caseId: record.caseId, proposalDigest: record.assessment.proposal!.proposalDigest } });
    const result = await executeEc2Stop({ store, ec2, accountAlias: alias, region, arming: disarmed, loadControl: openControl, clock: () => LATER }, record.caseId);
    expect(result.status).toBe('refused');
    expect(result.reason).toMatch(/Dry-run/);
    expect(ec2.stops).toHaveLength(0);
  });

  it('stops an approved opted-in instance when armed, verifies by read-back, and Undo starts it again', async () => {
    const ec2 = new FakeEc2([instance()]);
    const { store, record } = await openCase(ec2);
    const digest = record.assessment.proposal!.proposalDigest;
    await decideEc2Case({ store, actor: actor(), accountAlias: alias, region, nowUtc: LATER, invokeExecutor: async () => {}, request: { kind: 'ec2', action: 'approve', caseId: record.caseId, proposalDigest: digest } });
    const deps = { store, ec2, accountAlias: alias, region, arming: armed, loadControl: openControl, clock: () => LATER, sleep: async () => {}, pollIntervalMs: 1, maxWaitMs: 10 };
    const stopped = await executeEc2Stop(deps, record.caseId);
    expect(stopped.status).toBe('stopped-verified');
    expect(ec2.stops).toEqual(['i-0123456789abcdef0']);
    // A second dispatch of the same approval does nothing.
    const again = await executeEc2Stop(deps, record.caseId);
    expect(again.status).toBe('stopped-verified');
    expect(ec2.stops).toHaveLength(1);

    const undo = await decideEc2Case({ store, actor: actor(['credit-guard:undo-operator']), accountAlias: alias, region, nowUtc: LATER, invokeExecutor: async () => {}, request: { kind: 'ec2', action: 'undo', caseId: record.caseId, proposalDigest: digest } });
    expect(undo.accepted).toBe(true);
    const restored = await executeEc2Start(deps, record.caseId);
    expect(restored.status).toBe('restored-verified');
    expect(ec2.starts).toEqual(['i-0123456789abcdef0']);

    const entries = await store.listAuditEntries();
    expect(entries.map((e) => e.phase)).toEqual(['approval', 'verification', 'undo', 'undo']);
    expect(verifyAuditChain(entries).valid).toBe(true);
  });

  it('refuses at execution time on drift: opt-in removed, protection added, relaunch, or stop protection', async () => {
    const drifts: Array<[string, Partial<LiveEc2Instance>]> = [
      ['opt-in removed', { tags: {} }],
      ['protected tag added', { tags: { 'credit-guard:opt-in': 'true', 'credit-guard:protected': 'true' } }],
      ['relaunched', { launchTimeUtc: '2026-12-20T10:01:00Z' }],
      ['stop protection on', { stopProtectionEnabled: true }],
      ['joined ASG', { managedByGroup: true }],
    ];
    for (const [label, drift] of drifts) {
      const ec2 = new FakeEc2([instance()]);
      const { store, record } = await openCase(ec2);
      await decideEc2Case({ store, actor: actor(), accountAlias: alias, region, nowUtc: LATER, invokeExecutor: async () => {}, request: { kind: 'ec2', action: 'approve', caseId: record.caseId, proposalDigest: record.assessment.proposal!.proposalDigest } });
      ec2.instances.set(record.instanceId, { ...instance(), ...drift });
      const result = await executeEc2Stop({ store, ec2, accountAlias: alias, region, arming: armed, loadControl: openControl, clock: () => LATER }, record.caseId);
      expect(result.status, label).toBe('refused');
      expect(ec2.stops, label).toHaveLength(0);
    }
  });

  it('holds an ambiguous stop and reconciles it on the next sweep by read-back', async () => {
    const ec2 = new FakeEc2([instance()]);
    const { store, record } = await openCase(ec2);
    await decideEc2Case({ store, actor: actor(), accountAlias: alias, region, nowUtc: LATER, invokeExecutor: async () => {}, request: { kind: 'ec2', action: 'approve', caseId: record.caseId, proposalDigest: record.assessment.proposal!.proposalDigest } });
    ec2.afterStopState = 'stopping';
    const result = await executeEc2Stop({ store, ec2, accountAlias: alias, region, arming: armed, loadControl: openControl, clock: () => LATER, sleep: async () => {}, pollIntervalMs: 1, maxWaitMs: 5 }, record.caseId);
    expect(result.status).toBe('stop-unverified');
    ec2.instances.set(record.instanceId, { ...instance(), state: 'stopped' });
    await sweepOnce(store, ec2, [], '2026-12-20T10:10:00Z');
    expect((await store.getEc2Case(alias, region, record.caseId))!.status).toBe('stopped-verified');
  });

  it('keeps the arming window time-boxed to 60 minutes and Cedar fails closed when disarmed', () => {
    expect(isEc2ArmingWindowOpen(armed, LATER)).toBe(true);
    expect(isEc2ArmingWindowOpen({ ...armed, ec2Armed: false }, LATER)).toBe(false);
    expect(isEc2ArmingWindowOpen({ ...armed, armedUntilUtc: '2026-12-20T11:00:00Z' }, LATER)).toBe(false);
    expect(isEc2ArmingWindowOpen(armed, '2026-12-20T10:41:00Z')).toBe(false);
    const base = { action: 'stop-ec2-instance' as const, policyScope: { accountAlias: alias, region }, accountAlias: alias, region, resourceId: 'ec2:inst-x', live: instance(), proposalLaunchTimeUtc: instance().launchTimeUtc, stoppedByCreditGuard: false };
    expect(evaluateEc2Cedar({ ...base, armed: true }).permit).toBe(true);
    expect(evaluateEc2Cedar({ ...base, armed: false }).permit).toBe(false);
    expect(evaluateEc2Cedar({ ...base, armed: true, accountAlias: 'other-acct' }).permit).toBe(false);
    expect(evaluateEc2Cedar({ ...base, action: 'start-ec2-instance', armed: true }).permit).toBe(false);
  });

  it('routes EC2 state-change events to a single-instance sweep and scheduled events to both sweeps', async () => {
    const calls: string[] = [];
    const handlers = {
      ec2SweepHandler: async (e?: { instanceId?: string; detectedVia?: string }) => {
        calls.push(`ec2:${e?.instanceId ?? 'all'}:${e?.detectedVia}`);
        return { ec2: [] };
      },
      scheduledInvestigatorHandler: async () => {
        calls.push('lambda');
        return { status: 'insufficient-evidence' };
      },
    } as unknown as S02WorkerHandlers;
    const stateChange = {
      source: 'aws.ec2',
      'detail-type': 'EC2 Instance State-change Notification',
      detail: { 'instance-id': 'i-0123456789abcdef0', state: 'running' },
    };
    expect(ec2StateChangeInstanceId(stateChange)).toBe('i-0123456789abcdef0');
    await routeScheduledInvestigatorEvent(handlers, stateChange);
    expect(calls).toEqual(['ec2:i-0123456789abcdef0:eventbridge']);
    calls.length = 0;
    await routeScheduledInvestigatorEvent(handlers, { source: 'aws.events', 'detail-type': 'Scheduled Event' });
    expect(calls).toEqual(['lambda', 'ec2:all:sweep']);
    calls.length = 0;
    await routeScheduledInvestigatorEvent(handlers, { resourceId: 'lambda:x', functionName: 'x' });
    expect(calls).toEqual(['lambda']);
  });
});

describe('EC2 live Price List reader', () => {
  it('reads SDK LazyJsonString entries and skips Multi-AZ EBS and non-shared compute rows', async () => {
    const { createAwsSdkEc2PriceCatalogReader } = await import('@credit-guard/response');
    const product = (usagetype: string, usd: string) =>
      // The SDK wraps each entry in a String-like object, not a primitive string.
      new String(
        JSON.stringify({
          product: { sku: `SKU-${usagetype}`, attributes: { usagetype } },
          terms: { OnDemand: { t: { effectiveDate: '2026-12-01T00:00:00Z', priceDimensions: { d: { pricePerUnit: { USD: usd }, beginRange: '0' } } } } },
        }),
      );
    const fake = {
      async send(cmd: { input: { ServiceCode: string; Filters: Array<{ Field: string; Value: string }> } }) {
        const f = Object.fromEntries(cmd.input.Filters.map((x) => [x.Field, x.Value]));
        if (f['productFamily'] === 'Storage') {
          return { PriceList: [product('EBS:VolumeUsage.MULTI_AZ_1.gp3', '0.1600000000'), product('EBS:VolumeUsage.gp3', '0.0800000000')] };
        }
        return { PriceList: [product('HostBoxUsage:t3.micro', '0.0000000000'), product('BoxUsage:t3.micro', '0.0104000000')] };
      },
    };
    const reader = createAwsSdkEc2PriceCatalogReader({ client: fake as never });
    const catalog = await reader.read({
      region: 'us-east-1',
      computeKeys: [{ instanceType: 't3.micro', operatingSystem: 'Linux', tenancy: 'shared' }],
      volumeTypes: ['gp3'],
      includePublicIpv4: false,
      nowUtc: NOW,
    });
    const rates = Object.fromEntries(catalog!.rates.map((r) => [r.meter, r.ratePerUnitUsd]));
    expect(rates).toEqual({ 'ec2-compute': '0.0104', 'ebs-storage': '0.08' });
    expect(catalog!.rates.every((r) => r.source === 'aws-price-list-api')).toBe(true);
  });
});

describe('EC2 re-proposal cooldown', () => {
  it('re-proposes 15 minutes after a refusal but stays quiet for hours after a decline', async () => {
    const ec2 = new FakeEc2([instance()]);
    const { store, record } = await openCase(ec2);
    const digest = record.assessment.proposal!.proposalDigest;
    await decideEc2Case({ store, actor: actor(), accountAlias: alias, region, nowUtc: LATER, invokeExecutor: async () => {}, request: { kind: 'ec2', action: 'approve', caseId: record.caseId, proposalDigest: digest } });
    await executeEc2Stop({ store, ec2, accountAlias: alias, region, arming: disarmed, loadControl: openControl, clock: () => LATER }, record.caseId);
    expect((await sweepOnce(store, ec2, [], '2026-12-20T10:15:00Z'))[0]!.created).toBe(false);
    const again = await sweepOnce(store, ec2, [], '2026-12-20T10:21:00Z');
    expect(again[0]!.created).toBe(true);

    await decideEc2Case({ store, actor: actor(), accountAlias: alias, region, nowUtc: '2026-12-20T10:22:00Z', invokeExecutor: async () => {}, request: { kind: 'ec2', action: 'decline', caseId: again[0]!.caseId!, proposalDigest: (await store.getEc2Case(alias, region, again[0]!.caseId!))!.assessment.proposal!.proposalDigest } });
    expect((await sweepOnce(store, ec2, [], '2026-12-20T12:00:00Z'))[0]!.created).toBe(false);
  });

  it('stays quiet after Undo even though the restart gives the instance a new launch time (live, Dec 20)', async () => {
    const ec2 = new FakeEc2([instance()]);
    const { store, record } = await openCase(ec2);
    // The operator undid a stop: the case is restored-verified and EC2 reports a new LaunchTime.
    await store.replaceEc2CaseConditionally(record, { ...record, status: 'restored-verified', version: record.version + 1, updatedAtUtc: '2026-12-20T10:05:00Z' });
    const id = [...ec2.instances.keys()][0]!;
    ec2.instances.set(id, { ...ec2.instances.get(id)!, launchTimeUtc: '2026-12-20T10:05:00Z' });
    // Idle again 40 minutes later: a new incident for the detector, but still the same instance.
    expect((await sweepOnce(store, ec2, [], '2026-12-20T10:45:00Z'))[0]!.created).toBe(false);
  });
});

describe('EC2 execution-time safety (Codex 15:47 findings)', () => {
  const fast = { sleep: async () => {}, pollIntervalMs: 1, maxWaitMs: 10 };
  type ControlLoader = () => Promise<{ globalPause: boolean; dryRun: boolean } | null>;
  const deps = (store: InMemoryDynamoDbResponseStore, ec2: FakeEc2, clock: string, loadControl: ControlLoader = openControl) => ({
    store, ec2, accountAlias: alias, region, arming: armed, loadControl, clock: () => clock, ...fast,
  });
  const approve = (store: InMemoryDynamoDbResponseStore, record: { caseId: string; assessment: { proposal?: { proposalDigest: string } | null } }, nowUtc = LATER) =>
    decideEc2Case({ store, actor: actor(), accountAlias: alias, region, nowUtc, invokeExecutor: async () => {}, request: { kind: 'ec2', action: 'approve', caseId: record.caseId, proposalDigest: record.assessment.proposal!.proposalDigest } });
  const requestUndo = (store: InMemoryDynamoDbResponseStore, record: { caseId: string; assessment: { proposal?: { proposalDigest: string } | null } }, nowUtc = LATER) =>
    decideEc2Case({ store, actor: actor(['credit-guard:undo-operator']), accountAlias: alias, region, nowUtc, invokeExecutor: async () => {}, request: { kind: 'ec2', action: 'undo', caseId: record.caseId, proposalDigest: record.assessment.proposal!.proposalDigest } });
  const lastOutcome = async (store: InMemoryDynamoDbResponseStore) => (await store.listAuditEntries()).at(-1)!.outcome;

  it('refuses an armed, approved stop when the trusted control is in dry-run or the brake is on', async () => {
    for (const [label, control] of [['dry-run', { globalPause: false, dryRun: true }], ['brake', { globalPause: true, dryRun: false }]] as const) {
      const ec2 = new FakeEc2([instance()]);
      const { store, record } = await openCase(ec2);
      await approve(store, record);
      const result = await executeEc2Stop(deps(store, ec2, LATER, async () => control), record.caseId);
      expect(result.status, label).toBe('refused');
      expect(result.reason, label).toMatch(label === 'brake' ? /emergency brake/ : /dry-run/);
      expect(ec2.stops, label).toHaveLength(0);
      expect(await lastOutcome(store), label).toBe('denied-dry-run-or-paused');
    }
  });

  it('fails closed when the trusted control is missing or unreadable', async () => {
    const loaders: ControlLoader[] = [async () => null, async () => { throw Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' }); }];
    for (const loadControl of loaders) {
      const ec2 = new FakeEc2([instance()]);
      const { store, record } = await openCase(ec2);
      await approve(store, record);
      const result = await executeEc2Stop(deps(store, ec2, LATER, loadControl), record.caseId);
      expect(result.status).toBe('refused');
      expect(result.reason).toMatch(/failing closed/);
      expect(ec2.stops).toHaveLength(0);
      expect(await lastOutcome(store)).toBe('denied-missing-trusted-state');
    }
  });

  it('keeps a stopped instance stopped when Undo runs under the brake, and lets a later Undo through', async () => {
    const ec2 = new FakeEc2([instance()]);
    const { store, record } = await openCase(ec2);
    await approve(store, record);
    expect((await executeEc2Stop(deps(store, ec2, LATER), record.caseId)).status).toBe('stopped-verified');
    await requestUndo(store, record);
    const braked = await executeEc2Start(deps(store, ec2, LATER, async () => ({ globalPause: true, dryRun: false })), record.caseId);
    expect(braked.status).toBe('stopped-verified');
    expect(ec2.starts).toHaveLength(0);
    await requestUndo(store, record, '2026-12-20T10:06:00Z');
    const restored = await executeEc2Start(deps(store, ec2, '2026-12-20T10:06:00Z'), record.caseId);
    expect(restored.status).toBe('restored-verified');
    expect(ec2.starts).toHaveLength(1);
  });

  it('re-checks proposal expiry and approval freshness immediately before the write', async () => {
    // Proposal expired (TTL 1 h from 10:00) by the time the executor runs.
    let ec2 = new FakeEc2([instance()]);
    let opened = await openCase(ec2);
    await approve(opened.store, opened.record, '2026-12-20T10:59:00Z');
    let result = await executeEc2Stop(deps(opened.store, ec2, '2026-12-20T11:00:30Z'), opened.record.caseId);
    expect(result.status).toBe('expired');
    expect(result.reason).toMatch(/expired/);
    expect(ec2.stops).toHaveLength(0);
    expect(await lastOutcome(opened.store)).toBe('denied-expired');

    // Approval older than the 10-minute dispatch window.
    ec2 = new FakeEc2([instance()]);
    opened = await openCase(ec2);
    await approve(opened.store, opened.record);
    result = await executeEc2Stop(deps(opened.store, ec2, '2026-12-20T10:16:00Z'), opened.record.caseId);
    expect(result.status).toBe('expired');
    expect(result.reason).toMatch(/lapsed/);
    expect(ec2.stops).toHaveLength(0);
  });

  it('lets a lapsed Undo request fall back to stopped instead of starting late', async () => {
    const ec2 = new FakeEc2([instance()]);
    const { store, record } = await openCase(ec2);
    await approve(store, record);
    await executeEc2Stop(deps(store, ec2, LATER), record.caseId);
    await requestUndo(store, record);
    const result = await executeEc2Start(deps(store, ec2, '2026-12-20T10:16:00Z'), record.caseId);
    expect(result.status).toBe('stopped-verified');
    expect(result.reason).toMatch(/lapsed/);
    expect(ec2.starts).toHaveLength(0);
  });

  it('expires an approval the executor never claimed, without re-dispatching it', async () => {
    const ec2 = new FakeEc2([instance()]);
    const { store, record } = await openCase(ec2);
    await approve(store, record);
    // 10:10 is inside the dispatch window: untouched.
    await sweepOnce(store, ec2, [], '2026-12-20T10:10:00Z');
    expect((await store.getEc2Case(alias, region, record.caseId))!.status).toBe('approved');
    await sweepOnce(store, ec2, [], '2026-12-20T10:16:00Z');
    const after = (await store.getEc2Case(alias, region, record.caseId))!;
    expect(after.status).toBe('expired');
    expect(after.lastReason).toMatch(/nothing was written/);
    expect(ec2.stops).toHaveLength(0);
    expect(await lastOutcome(store)).toBe('denied-expired');
  });

  it('resolves stuck stopping / starting / undo-requested cases from live state', async () => {
    type Row = [string, 'stopping' | 'starting' | 'undo-requested', LiveEc2Instance['state'], string, string];
    const rows: Row[] = [
      ['stopping, now stopped', 'stopping', 'stopped', 'stopped-verified', 'recovered-readback-verified-applied'],
      ['stopping, still running', 'stopping', 'running', 'refused', 'recovered-readback-not-applied'],
      ['stopping, still stopping', 'stopping', 'stopping', 'stop-unverified', 'held-ambiguous-write'],
      ['starting, now running', 'starting', 'running', 'restored-verified', 'recovered-readback-verified-applied'],
      ['starting, still stopped', 'starting', 'stopped', 'stopped-verified', 'recovered-readback-not-applied'],
      ['starting, pending', 'starting', 'pending', 'undo-unverified', 'held-ambiguous-write'],
      ['undo lapsed, stopped', 'undo-requested', 'stopped', 'stopped-verified', 'denied-expired'],
    ];
    for (const [label, stuck, liveState, expected, outcome] of rows) {
      const ec2 = new FakeEc2([instance()]);
      const { store, record } = await openCase(ec2);
      await store.replaceEc2CaseConditionally(record, {
        ...record,
        status: stuck,
        approvedBy: 'operator-alpha',
        approvedAtUtc: LATER,
        undoBy: stuck === 'stopping' ? null : 'operator-alpha',
        undoAtUtc: stuck === 'stopping' ? null : LATER,
        version: record.version + 1,
        updatedAtUtc: LATER,
      });
      ec2.instances.set(record.instanceId, { ...instance(), state: liveState });
      // Not stale yet at 10:15: untouched.
      await sweepOnce(store, ec2, [], '2026-12-20T10:15:00Z');
      expect((await store.getEc2Case(alias, region, record.caseId))!.status, label).toBe(stuck);
      await sweepOnce(store, ec2, [], '2026-12-20T10:21:00Z');
      expect((await store.getEc2Case(alias, region, record.caseId))!.status, label).toBe(expected);
      expect(await lastOutcome(store), label).toBe(outcome);
      expect(ec2.stops.length + ec2.starts.length, label).toBe(0);
    }
  });

  it('leaves the case and the audit log alone when the recovery write loses a race', async () => {
    const ec2 = new FakeEc2([instance()]);
    const { store, record } = await openCase(ec2);
    await approve(store, record);
    const auditBefore = (await store.listAuditEntries()).length;
    const original = store.replaceEc2CaseConditionally.bind(store);
    let failNext = true;
    store.replaceEc2CaseConditionally = async (prev, next) => {
      if (failNext && next.caseId === record.caseId) {
        failNext = false;
        throw Object.assign(new Error('version moved'), { name: 'ConditionalCheckFailedException' });
      }
      return original(prev, next);
    };
    await sweepOnce(store, ec2, [], '2026-12-20T10:16:00Z');
    expect((await store.getEc2Case(alias, region, record.caseId))!.status).toBe('approved');
    expect((await store.listAuditEntries()).length).toBe(auditBefore);
  });
});
