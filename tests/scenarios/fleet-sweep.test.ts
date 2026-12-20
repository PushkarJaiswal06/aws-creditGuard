import { describe, expect, it } from 'vitest';
import type { CloudWatchMetricsClient, LambdaConfigClient } from '@credit-guard/collectors';
import { SCHEMA_VERSION_V1, type ResponseControlState, type WorkloadIntent } from '@credit-guard/contracts';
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
  MAX_FLEET_TARGETS_PER_SWEEP,
  bootstrapLiveConfigurationSnapshot,
  buildDefaultCedarPolicySet,
  createS02WorkerHandlers,
  isMutationArmingWindowValid,
} from '@credit-guard/response';

// Production fleet mode: one scheduled sweep covers every discovered Lambda.
const ACCOUNT = '111122223333';
const POLICY = 'cedar-v1.0.0-ask-default';

function control(resourceId: string, protectionStatus: 'opted-in' | 'unmanaged'): ResponseControlState {
  return {
    schemaVersion: SCHEMA_VERSION_V1,
    accountAlias: WINTER_FEST_ACCOUNT,
    expectedAwsAccountId: ACCOUNT,
    region: WINTER_FEST_REGION,
    resourceId,
    protectionStatus,
    globalPause: false,
    dryRun: true,
    emergencyBrakeEnabled: false,
    policyVersion: POLICY,
    standingPolicies: [],
    cedarPolicySet: buildDefaultCedarPolicySet({
      policyVersion: POLICY,
      accountAlias: WINTER_FEST_ACCOUNT,
      region: WINTER_FEST_REGION,
      resourceId,
    }),
    updatedAtUtc: '2026-12-18T22:20:00Z',
  };
}

function secondIntent(): WorkloadIntent {
  const base = buildRehearsalWorkloadIntent({ referenceUtc: '2026-12-18T22:25:00Z', protectionStatus: 'opted-in' });
  return { ...base, resourceId: 'lambda:orders-api', protectionStatus: 'unmanaged', optedInActions: [], triggerType: 'unknown', queueSnapshot: null };
}

async function seed() {
  const store = new InMemoryDynamoDbResponseStore();
  const primaryIntent = buildRehearsalWorkloadIntent({ referenceUtc: '2026-12-18T22:25:00Z', protectionStatus: 'opted-in' });
  const result = await bootstrapLiveConfigurationSnapshot({
    store,
    controlState: control(REHEARSAL_LAMBDA_ID, 'opted-in'),
    intent: primaryIntent,
    priceCatalog: PRICE_CATALOG_V1,
    funding: buildFreeFundingDepletionEarlier('2026-12-18T22:15:00Z'),
    fleetTargets: [{ intent: secondIntent(), controlState: control('lambda:orders-api', 'unmanaged') }],
  });
  return { store, result };
}

const telemetry = (calls: string[]): { priceCatalog: typeof PRICE_CATALOG_V1; metricsClient: CloudWatchMetricsClient; lambdaConfigClient: LambdaConfigClient } => ({
  priceCatalog: PRICE_CATALOG_V1,
  metricsClient: {
    async getMetricData(): Promise<never> {
      return {
        MetricDataResults: [
          { Id: 'lambda_requests', StatusCode: 'Complete', Timestamps: [new Date('2026-12-18T22:20:00Z')], Values: [1_200_000] },
          { Id: 'lambda_duration', StatusCode: 'Complete', Timestamps: [new Date('2026-12-18T22:20:00Z')], Values: [360_000_000] },
        ],
      } as never;
    },
  } as CloudWatchMetricsClient,
  lambdaConfigClient: {
    async getFunctionConfiguration(input: { FunctionName: string }): Promise<never> {
      calls.push(input.FunctionName);
      return {
        FunctionName: input.FunctionName,
        FunctionArn: `arn:aws:lambda:${WINTER_FEST_REGION}:${ACCOUNT}:function:${input.FunctionName}`,
        MemorySize: 1024,
        Architectures: ['x86_64'],
        RevisionId: 'rev-12',
        LastModified: '2026-12-18T21:55:00.000+0000',
      } as never;
    },
    async getFunctionConcurrency(): Promise<never> {
      return {} as never;
    },
  } as unknown as LambdaConfigClient,
});

describe('Fleet registry and multi-target scheduled sweep', () => {
  it('bootstrap writes every target and a read-back verified FLEET registry', async () => {
    const { store, result } = await seed();
    expect(result.fleetTargetCount).toBe(2);
    const fleet = await store.getTrustedFleetRegistry(WINTER_FEST_ACCOUNT, WINTER_FEST_REGION);
    expect(fleet?.targets.map((t) => t.resourceId)).toEqual([REHEARSAL_LAMBDA_ID, 'lambda:orders-api']);
    expect(await store.getTrustedWorkloadIntent(WINTER_FEST_ACCOUNT, WINTER_FEST_REGION, 'lambda:orders-api')).not.toBeNull();
  });

  it('refuses a fleet target from another account scope', async () => {
    const store = new InMemoryDynamoDbResponseStore();
    await expect(
      bootstrapLiveConfigurationSnapshot({
        store,
        controlState: control(REHEARSAL_LAMBDA_ID, 'opted-in'),
        intent: buildRehearsalWorkloadIntent({ referenceUtc: '2026-12-18T22:25:00Z', protectionStatus: 'opted-in' }),
        priceCatalog: PRICE_CATALOG_V1,
        funding: buildFreeFundingDepletionEarlier('2026-12-18T22:15:00Z'),
        fleetTargets: [{ intent: secondIntent(), controlState: { ...control('lambda:orders-api', 'unmanaged'), expectedAwsAccountId: '999988887777' } }],
      }),
    ).rejects.toThrow(/Fleet target/);
  });

  it('a scheduled sweep investigates every fleet target and isolates per-target failures', async () => {
    const { store } = await seed();
    // A third, registered target with no trusted intent must fail alone.
    const fleet = (await store.getTrustedFleetRegistry(WINTER_FEST_ACCOUNT, WINTER_FEST_REGION))!;
    await store.putTrustedFleetRegistry({
      ...fleet,
      targets: [...fleet.targets, { resourceId: 'lambda:no-intent', functionName: 'no-intent' }],
    });
    const calls: string[] = [];
    const workers = createS02WorkerHandlers({
      store,
      lambdaClient: { async putFunctionConcurrency() { throw new Error('no writes'); }, async deleteFunctionConcurrency() { throw new Error('no writes'); }, async getFunctionConcurrency() { return {}; } } as never,
      callbackClient: { async sendTaskSuccess() {}, async sendTaskFailure() {} },
      authConfig: { expectedIssuer: 'https://issuer', expectedAudience: 'aud', trustApiGatewayAuthorizer: false },
      serviceClock: () => '2026-12-18T22:26:00Z',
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
      telemetryClients: telemetry(calls),
    });
    const out = await workers.scheduledInvestigatorHandler({ source: 'aws.events', 'detail-type': 'Scheduled Event' });
    expect(out.fleet?.map((f) => f.resourceId)).toEqual([REHEARSAL_LAMBDA_ID, 'lambda:orders-api', 'lambda:no-intent']);
    expect(out.fleet?.[1]?.status).not.toBe('error');
    expect(out.fleet?.[2]).toMatchObject({ status: 'error' });
    expect(out.fleet?.[2]?.error).toMatch(/WorkloadIntent missing/);
    expect(calls).toContain('orders-api');
    // The unmanaged target is observed but never gets an action proposal.
    expect(out.fleet?.[1]?.proposalId).toBeNull();
    expect(MAX_FLEET_TARGETS_PER_SWEEP).toBeLessThanOrEqual(20);
  });

  it('an explicit target still investigates only that target', async () => {
    const { store } = await seed();
    const calls: string[] = [];
    const workers = createS02WorkerHandlers({
      store,
      lambdaClient: {} as never,
      callbackClient: { async sendTaskSuccess() {}, async sendTaskFailure() {} },
      authConfig: { expectedIssuer: 'https://issuer', expectedAudience: 'aud', trustApiGatewayAuthorizer: false },
      serviceClock: () => '2026-12-18T22:26:00Z',
      accountAlias: WINTER_FEST_ACCOUNT,
      expectedAwsAccountId: ACCOUNT,
      region: WINTER_FEST_REGION,
      mutationsEnabled: false,
      investigatorConfig: { bedrockEnabled: false, defaultPriceVersion: PRICE_CATALOG_V1.priceVersion },
      telemetryClients: telemetry(calls),
    });
    const out = await workers.scheduledInvestigatorHandler({ resourceId: 'lambda:orders-api', functionName: 'orders-api' });
    expect(out.fleet).toBeUndefined();
    expect(calls).toEqual(['orders-api']);
  });
});

describe('Arming allow-list of exact opted-in ARNs', () => {
  const a = `arn:aws:lambda:us-east-1:${ACCOUNT}:function:a`;
  const b = `arn:aws:lambda:us-east-1:${ACCOUNT}:function:b`;
  const window = { mutationsArmedAtUtc: '2026-12-20T10:00:00Z', mutationsArmedUntilUtc: '2026-12-20T10:30:00Z', nowUtc: '2026-12-20T10:05:00Z' };
  it('allows any listed ARN and nothing else', () => {
    expect(isMutationArmingWindowValid({ ...window, allowedMutationArn: `${a},${b}`, targetArn: b })).toBe(true);
    expect(isMutationArmingWindowValid({ ...window, allowedMutationArn: a, targetArn: b })).toBe(false);
  });
  it('refuses wildcards and expired windows', () => {
    expect(isMutationArmingWindowValid({ ...window, allowedMutationArn: `arn:aws:lambda:us-east-1:${ACCOUNT}:function:*`, targetArn: a })).toBe(false);
    expect(isMutationArmingWindowValid({ ...window, allowedMutationArn: a, targetArn: a, nowUtc: '2026-12-20T10:31:00Z' })).toBe(false);
  });
});
