import { describe, expect, it } from 'vitest';
import type { CloudWatchMetricsClient, LambdaConfigClient } from '@credit-guard/collectors';
import { SCHEMA_VERSION_V1, type ResponseControlState } from '@credit-guard/contracts';
import {
  PRICE_CATALOG_V1,
  REHEARSAL_LAMBDA_ID,
  WINTER_FEST_ACCOUNT,
  WINTER_FEST_REGION,
  buildFreeFundingDepletionEarlier,
  buildRehearsalWorkloadIntent,
} from '@credit-guard/estimator';
import {
  InMemoryDynamoDbResponseStore,
  bootstrapLiveConfigurationSnapshot,
  buildDefaultCedarPolicySet,
  createS02WorkerHandlers,
} from '@credit-guard/response';

// Real-time scheduled detection: each sweep evaluates the latest settled, aligned
// 5-minute bucket, and a sustained spike raises one proposal per resource at a time.
const ACCOUNT = '111122223333';
const POLICY = 'cedar-v1.0.0-ask-default';

function control(): ResponseControlState {
  return {
    schemaVersion: SCHEMA_VERSION_V1,
    accountAlias: WINTER_FEST_ACCOUNT,
    expectedAwsAccountId: ACCOUNT,
    region: WINTER_FEST_REGION,
    resourceId: REHEARSAL_LAMBDA_ID,
    protectionStatus: 'opted-in',
    globalPause: false,
    dryRun: true,
    emergencyBrakeEnabled: false,
    policyVersion: POLICY,
    standingPolicies: [],
    cedarPolicySet: buildDefaultCedarPolicySet({
      policyVersion: POLICY,
      accountAlias: WINTER_FEST_ACCOUNT,
      region: WINTER_FEST_REGION,
      resourceId: REHEARSAL_LAMBDA_ID,
    }),
    updatedAtUtc: '2026-12-18T22:00:00Z',
  };
}

async function seed(fundingAtUtc: string) {
  const store = new InMemoryDynamoDbResponseStore();
  await bootstrapLiveConfigurationSnapshot({
    store,
    controlState: control(),
    // Not queue-triggered, so the proposal does not depend on a live SQS snapshot.
    intent: {
      ...buildRehearsalWorkloadIntent({ referenceUtc: '2026-12-18T22:00:00Z', protectionStatus: 'opted-in' }),
      triggerType: 'unknown',
      queueSnapshot: null,
    },
    priceCatalog: PRICE_CATALOG_V1,
    funding: buildFreeFundingDepletionEarlier(fundingAtUtc),
  });
  return store;
}

function workers(store: InMemoryDynamoDbResponseStore, clock: { now: string; quiet?: boolean }, windows: { start: string; end: string }[]) {
  const metricsClient = {
    async getMetricData(input: { StartTime: Date; EndTime: Date }): Promise<never> {
      windows.push({ start: input.StartTime.toISOString(), end: input.EndTime.toISOString() });
      // One datapoint per meter at the start of the requested (aligned) bucket.
      const ts = new Date(input.StartTime);
      if (clock.quiet) {
        // CloudWatch publishes no Lambda datapoints for a bucket without invocations.
        return {
          MetricDataResults: [
            { Id: 'lambda_requests', StatusCode: 'Complete', Timestamps: [], Values: [] },
            { Id: 'lambda_duration', StatusCode: 'Complete', Timestamps: [], Values: [] },
          ],
        } as never;
      }
      return {
        MetricDataResults: [
          { Id: 'lambda_requests', StatusCode: 'Complete', Timestamps: [ts], Values: [1_200_000] },
          { Id: 'lambda_duration', StatusCode: 'Complete', Timestamps: [ts], Values: [360_000_000] },
        ],
      } as never;
    },
  } as unknown as CloudWatchMetricsClient;
  const lambdaConfigClient = {
    async getFunctionConfiguration(input: { FunctionName: string }): Promise<never> {
      return {
        FunctionName: input.FunctionName,
        FunctionArn: `arn:aws:lambda:${WINTER_FEST_REGION}:${ACCOUNT}:function:${input.FunctionName}`,
        MemorySize: 1024,
        Architectures: ['x86_64'],
        RevisionId: 'rev-12',
        LastModified: '2026-12-18T21:00:00.000+0000',
      } as never;
    },
    async getFunctionConcurrency(): Promise<never> {
      return {} as never;
    },
  } as unknown as LambdaConfigClient;
  return createS02WorkerHandlers({
    store,
    lambdaClient: {} as never,
    callbackClient: { async sendTaskSuccess() {}, async sendTaskFailure() {} },
    authConfig: { expectedIssuer: 'https://issuer', expectedAudience: 'aud', trustApiGatewayAuthorizer: false },
    serviceClock: () => clock.now,
    accountAlias: WINTER_FEST_ACCOUNT,
    expectedAwsAccountId: ACCOUNT,
    region: WINTER_FEST_REGION,
    mutationsEnabled: false,
    investigatorConfig: {
      bedrockEnabled: false,
      defaultResourceId: REHEARSAL_LAMBDA_ID,
      defaultFunctionName: 'winter-fest-rehearsal-clip-processor',
      defaultPriceVersion: PRICE_CATALOG_V1.priceVersion,
    },
    telemetryClients: { priceCatalog: PRICE_CATALOG_V1, metricsClient, lambdaConfigClient },
  });
}

describe('Scheduled sweep window and one open proposal per resource', () => {
  it('queries exactly the latest settled 5-minute bucket aligned to the metric period', async () => {
    const store = await seed('2026-12-18T22:20:00Z');
    const windows: { start: string; end: string }[] = [];
    const clock = { now: '2026-12-18T22:27:45.000Z' };
    await workers(store, clock, windows).scheduledInvestigatorHandler({ source: 'aws.events', 'detail-type': 'Scheduled Event' });
    expect(windows[0]).toEqual({ start: '2026-12-18T22:20:00.000Z', end: '2026-12-18T22:25:00.000Z' });
  });

  it('a sustained spike across two sweeps keeps one open proposal instead of raising a second', async () => {
    const store = await seed('2026-12-18T22:20:00Z');
    const windows: { start: string; end: string }[] = [];
    const clock = { now: '2026-12-18T22:27:45.000Z' };
    const w = workers(store, clock, windows);
    const first = await w.scheduledInvestigatorHandler({ source: 'aws.events', 'detail-type': 'Scheduled Event' });
    expect(first.revision.status).toBe('awaiting-approval');
    expect(first.revision.proposal).not.toBeNull();

    clock.now = '2026-12-18T22:32:45.000Z';
    const second = await w.scheduledInvestigatorHandler({ source: 'aws.events', 'detail-type': 'Scheduled Event' });
    expect(windows[1]).toEqual({ start: '2026-12-18T22:25:00.000Z', end: '2026-12-18T22:30:00.000Z' });
    // The new bucket is a different incident, but the open proposal holds the resource.
    expect(second.assessment.incident.incidentId).not.toBe(first.revision.incidentId);
    expect(second.deduped).toBe(true);
    expect(second.revision.incidentId).toBe(first.revision.incidentId);
    const listed = await store.listLatestIncidentRevisions({
      accountAlias: WINTER_FEST_ACCOUNT,
      region: WINTER_FEST_REGION,
      resourceId: REHEARSAL_LAMBDA_ID,
    });
    expect(listed.filter((r) => r.proposal !== null)).toHaveLength(1);
  });

  it('a quiet bucket after a spike writes no empty incident and keeps the real one current', async () => {
    const store = await seed('2026-12-18T22:20:00Z');
    const windows: { start: string; end: string }[] = [];
    const clock: { now: string; quiet?: boolean } = { now: '2026-12-18T22:27:45.000Z' };
    const w = workers(store, clock, windows);
    const spike = await w.scheduledInvestigatorHandler({ source: 'aws.events', 'detail-type': 'Scheduled Event' });
    clock.now = '2026-12-18T22:32:45.000Z';
    clock.quiet = true;
    const quiet = await w.scheduledInvestigatorHandler({ source: 'aws.events', 'detail-type': 'Scheduled Event' });
    expect(quiet.assessment.proposal).toBeNull();
    expect(quiet.deduped).toBe(true);
    expect(quiet.revision.incidentId).toBe(spike.revision.incidentId);
    const listed = await store.listLatestIncidentRevisions({
      accountAlias: WINTER_FEST_ACCOUNT,
      region: WINTER_FEST_REGION,
      resourceId: REHEARSAL_LAMBDA_ID,
    });
    expect(listed).toHaveLength(1);
  });
});
