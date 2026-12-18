import {
  Model,
  type BaseModelConfig,
  type Message,
  type ModelStreamEvent,
  type StreamOptions,
} from '@strands-agents/sdk';
import { describe, expect, it } from 'vitest';
import type { CloudWatchMetricsClient, LambdaConfigClient } from '@credit-guard/collectors';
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
  runScheduledScopedInvestigation,
} from '@credit-guard/response';

const EXPECTED_ACCOUNT_ID = '111122223333';

class ScriptedBedrockInvestigatorModel extends Model<BaseModelConfig> {
  private config: BaseModelConfig = { maxTokens: 500 };
  private turn = 0;
  public callCount = 0;

  public constructor(private readonly fail = false) {
    super();
  }

  public updateConfig(config: BaseModelConfig): void {
    this.config = { ...this.config, ...config };
  }

  public getConfig(): BaseModelConfig {
    return this.config;
  }

  public async *stream(
    messages: Message[],
    options?: StreamOptions,
  ): AsyncIterable<ModelStreamEvent> {
    this.callCount += 1;
    if (this.fail) {
      throw new Error('Bedrock ConverseStream throttled');
    }
    const firstText = messages[0]?.content?.find((c) => 'text' in c) as { text?: string } | undefined;
    const promptObj = firstText?.text
      ? (JSON.parse(firstText.text) as { status?: string; evidence?: Array<{ evidenceId: string }> })
      : {};
    const evidenceIds = (promptObj.evidence ?? []).map((e) => e.evidenceId);
    const decision =
      promptObj.status === 'awaiting-approval' ? 'review-existing-proposal' : 'monitor';
    const turn = this.turn++;
    const selected = [
      { name: 'get_allowed_response', input: {} },
      { name: 'read_incident_evidence', input: { evidenceIds } },
      {
        name: 'strands_structured_output',
        input: {
          decision,
          evidenceIds,
        },
      },
    ][turn];
    if (!selected) {
      throw new Error(`Unexpected model turn ${turn}`);
    }
    if (!options?.toolSpecs?.some((s) => s.name === selected.name)) {
      throw new Error(`Missing tool ${selected.name}`);
    }
    yield { type: 'modelMessageStartEvent', role: 'assistant' };
    yield {
      type: 'modelContentBlockStartEvent',
      start: { type: 'toolUseStart', name: selected.name, toolUseId: `tool-${turn}` },
    };
    yield {
      type: 'modelContentBlockDeltaEvent',
      delta: { type: 'toolUseInputDelta', input: JSON.stringify(selected.input) },
    };
    yield { type: 'modelContentBlockStopEvent' };
    yield { type: 'modelMessageStopEvent', stopReason: 'toolUse' };
    yield { type: 'modelMetadataEvent' };
  }
}

function buildMetricsClient(requests: number, durationMs: number): CloudWatchMetricsClient {
  return {
    async getMetricData() {
      return {
        MetricDataResults: [
          {
            Id: 'lambda_requests',
            StatusCode: 'Complete',
            Timestamps: [new Date('2026-12-18T22:00:00Z')],
            Values: [requests],
          },
          {
            Id: 'lambda_duration',
            StatusCode: 'Complete',
            Timestamps: [new Date('2026-12-18T22:00:00Z')],
            Values: [durationMs],
          },
        ],
      };
    },
  };
}

function buildLambdaConfigClient(): LambdaConfigClient {
  return {
    async getFunctionConfiguration() {
      return {
        FunctionName: 'winter-fest-rehearsal-clip-processor',
        FunctionArn: `arn:aws:lambda:${WINTER_FEST_REGION}:${EXPECTED_ACCOUNT_ID}:function:winter-fest-rehearsal-clip-processor`,
        MemorySize: 1024,
        Architectures: ['x86_64'],
        RevisionId: 'rev-12',
        LastModified: '2026-12-18T21:55:00.000+0000',
      };
    },
    async getFunctionConcurrency() {
      return {};
    },
  };
}

describe('FR-05 / FR-10 / FR-11 scheduled scoped CloudWatch collector, durable incident revisions, deduped wakes, and Strands investigator fallback', () => {
  it('collects scoped CloudWatch metrics, persists conditional revision 1, dedupes identical wakes, and wakes Strands on state change', async () => {
    const store = new InMemoryDynamoDbResponseStore();
    const intent = buildRehearsalWorkloadIntent({
      referenceUtc: '2026-12-18T22:16:00Z',
      protectionStatus: 'opted-in',
      resourceId: REHEARSAL_LAMBDA_ID,
    });
    await store.putTrustedWorkloadIntent(intent);
    await store.putTrustedPriceCatalog(PRICE_CATALOG_V1);

    const funding = buildFreeFundingDepletionEarlier('2026-12-18T22:15:00Z');
    const metricsClient = buildMetricsClient(1_200_000, 360_000_000);
    const lambdaConfigClient = buildLambdaConfigClient();
    const queryWindow = {
      startUtc: '2026-12-18T22:00:00Z',
      endUtc: '2026-12-18T22:15:00Z',
    };
    const forecastHorizon = {
      startUtc: '2026-12-18T22:16:00Z',
      endUtc: '2026-12-19T10:16:00Z',
    };

    // First sweep: get deterministic evidenceIds via disabled model, or use scripted model with known evidenceIds
    const drySweep = await runScheduledScopedInvestigation({
      store,
      metricsClient,
      lambdaConfigClient,
      accountAlias: WINTER_FEST_ACCOUNT,
      expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
      region: WINTER_FEST_REGION,
      resourceId: REHEARSAL_LAMBDA_ID,
      functionName: 'winter-fest-rehearsal-clip-processor',
      funding,
      priceVersion: PRICE_CATALOG_V1.priceVersion,
      queryWindow,
      forecastHorizon,
      serviceClock: () => '2026-12-18T22:16:00Z',
      bedrockEnabled: false,
    });
    expect(drySweep.deduped).toBe(false);
    expect(drySweep.wokeInvestigator).toBe(true);
    expect(drySweep.revision.revision).toBe(1);
    expect(drySweep.revision.provenance).toBe('aws-live');
    expect(drySweep.investigation?.source).toBe('deterministic');
    expect(drySweep.investigation?.fallbackReason).toBe('model-disabled');

    // Second identical sweep: deduped wake! Revision stays 1, investigator is NOT woken.
    type SchedModel = NonNullable<Parameters<typeof runScheduledScopedInvestigation>[0]['model']>;
    const scriptedModel = new ScriptedBedrockInvestigatorModel();
    const dedupedSweep = await runScheduledScopedInvestigation({
      store,
      metricsClient,
      lambdaConfigClient,
      accountAlias: WINTER_FEST_ACCOUNT,
      expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
      region: WINTER_FEST_REGION,
      resourceId: REHEARSAL_LAMBDA_ID,
      functionName: 'winter-fest-rehearsal-clip-processor',
      funding,
      priceVersion: PRICE_CATALOG_V1.priceVersion,
      queryWindow,
      forecastHorizon,
      serviceClock: () => '2026-12-18T22:17:00Z',
      model: scriptedModel as unknown as SchedModel,
    });
    expect(dedupedSweep.deduped).toBe(true);
    expect(dedupedSweep.wokeInvestigator).toBe(false);
    expect(dedupedSweep.revision.revision).toBe(1);
    expect(scriptedModel.callCount).toBe(0);

    // Third sweep on same incident window with changed CloudWatch spike (higher duration): writes revision 2 and wakes Strands model
    const changedMetrics = buildMetricsClient(2_400_000, 720_000_000);
    const forceChanged = await runScheduledScopedInvestigation({
      store,
      metricsClient: changedMetrics,
      lambdaConfigClient,
      accountAlias: WINTER_FEST_ACCOUNT,
      expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
      region: WINTER_FEST_REGION,
      resourceId: REHEARSAL_LAMBDA_ID,
      functionName: 'winter-fest-rehearsal-clip-processor',
      funding,
      priceVersion: PRICE_CATALOG_V1.priceVersion,
      queryWindow,
      forecastHorizon,
      serviceClock: () => '2026-12-18T22:21:00Z',
      model: scriptedModel as unknown as SchedModel,
    });
    expect(forceChanged.deduped).toBe(false);
    expect(forceChanged.wokeInvestigator).toBe(true);
    expect(forceChanged.revision.revision).toBe(2);
    expect(forceChanged.investigation?.source).toBe('strands');
    expect(forceChanged.investigation?.fallbackReason).toBeNull();
    expect(scriptedModel.callCount).toBeGreaterThanOrEqual(1);

    // Fourth sweep with failing Bedrock provider: explicit deterministic fallback ('model-unavailable')
    const failingModel = new ScriptedBedrockInvestigatorModel(true);
    const fallbackSweep = await runScheduledScopedInvestigation({
      store,
      metricsClient: changedMetrics,
      lambdaConfigClient,
      accountAlias: WINTER_FEST_ACCOUNT,
      expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
      region: WINTER_FEST_REGION,
      resourceId: REHEARSAL_LAMBDA_ID,
      functionName: 'winter-fest-rehearsal-clip-processor',
      funding,
      priceVersion: PRICE_CATALOG_V1.priceVersion,
      queryWindow,
      forecastHorizon,
      serviceClock: () => '2026-12-18T22:26:00Z',
      model: failingModel as unknown as SchedModel,
      forceWake: true,
    });
    expect(fallbackSweep.revision.revision).toBe(3);
    expect(fallbackSweep.investigation?.source).toBe('deterministic');
    expect(fallbackSweep.investigation?.fallbackReason).toBe('model-unavailable');

    const auditEntries = await store.listAuditEntries({
      accountAlias: WINTER_FEST_ACCOUNT,
      region: WINTER_FEST_REGION,
      resourceId: REHEARSAL_LAMBDA_ID,
    });
    expect(auditEntries.length).toBe(3);
    expect(auditEntries.every((a) => a.phase === 'verification')).toBe(true);
  });

  it('recovers from a crash between revision write and model completion using a conditional wake lease without duplicating revisions', async () => {
    const store = new InMemoryDynamoDbResponseStore();
    const intent = buildRehearsalWorkloadIntent({
      referenceUtc: '2026-12-18T22:16:00Z',
      protectionStatus: 'opted-in',
      resourceId: REHEARSAL_LAMBDA_ID,
    });
    await store.putTrustedWorkloadIntent(intent);
    await store.putTrustedPriceCatalog(PRICE_CATALOG_V1);

    const funding = buildFreeFundingDepletionEarlier('2026-12-18T22:15:00Z');
    const metricsClient = buildMetricsClient(1_200_000, 360_000_000);
    const lambdaConfigClient = buildLambdaConfigClient();
    const queryWindow = {
      startUtc: '2026-12-18T22:00:00Z',
      endUtc: '2026-12-18T22:15:00Z',
    };
    const forecastHorizon = {
      startUtc: '2026-12-18T22:16:00Z',
      endUtc: '2026-12-19T10:16:00Z',
    };

    // Simulate a prior run that wrote revision 1 and acquired a wake lease, then crashed before completing
    const first = await runScheduledScopedInvestigation({
      store,
      metricsClient,
      lambdaConfigClient,
      accountAlias: WINTER_FEST_ACCOUNT,
      expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
      region: WINTER_FEST_REGION,
      resourceId: REHEARSAL_LAMBDA_ID,
      functionName: 'winter-fest-rehearsal-clip-processor',
      funding,
      priceVersion: PRICE_CATALOG_V1.priceVersion,
      queryWindow,
      forecastHorizon,
      serviceClock: () => '2026-12-18T22:16:00Z',
      bedrockEnabled: false,
    });
    expect(first.revision.revision).toBe(1);

    // Manually seed an incomplete expired wake lease for revision 2 to simulate crash recovery
    const rev2 = {
      ...first.revision,
      revision: 2,
      recordedAtUtc: '2026-12-18T22:17:00Z',
    };
    await store.putIncidentRevisionIfNext(rev2);
    await store.acquireInvestigationWakeLease({
      incidentId: rev2.incidentId,
      revision: 2,
      leaseOwner: 'crashed-worker',
      nowUtc: '2026-12-18T22:17:00Z',
      leaseTtlSeconds: 30,
    });

    // Parallel worker while lease is active (22:17:10Z < 22:17:30Z) skips without duplicating
    const parallelSkip = await runScheduledScopedInvestigation({
      store,
      metricsClient,
      lambdaConfigClient,
      accountAlias: WINTER_FEST_ACCOUNT,
      expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
      region: WINTER_FEST_REGION,
      resourceId: REHEARSAL_LAMBDA_ID,
      functionName: 'winter-fest-rehearsal-clip-processor',
      funding,
      priceVersion: PRICE_CATALOG_V1.priceVersion,
      queryWindow,
      forecastHorizon,
      serviceClock: () => '2026-12-18T22:17:10Z',
      bedrockEnabled: false,
    });
    expect(parallelSkip.deduped).toBe(true);
    expect(parallelSkip.wokeInvestigator).toBe(false);

    // Restarted worker after lease expiry (22:18:00Z) recovers revision 2 cleanly without creating revision 3
    type SchedModel = NonNullable<Parameters<typeof runScheduledScopedInvestigation>[0]['model']>;
    const recoveredModel = new ScriptedBedrockInvestigatorModel();
    const recovered = await runScheduledScopedInvestigation({
      store,
      metricsClient,
      lambdaConfigClient,
      accountAlias: WINTER_FEST_ACCOUNT,
      expectedAwsAccountId: EXPECTED_ACCOUNT_ID,
      region: WINTER_FEST_REGION,
      resourceId: REHEARSAL_LAMBDA_ID,
      functionName: 'winter-fest-rehearsal-clip-processor',
      funding,
      priceVersion: PRICE_CATALOG_V1.priceVersion,
      queryWindow,
      forecastHorizon,
      serviceClock: () => '2026-12-18T22:18:00Z',
      model: recoveredModel as unknown as SchedModel,
    });
    expect(recovered.deduped).toBe(false);
    expect(recovered.wokeInvestigator).toBe(true);
    expect(recovered.revision.revision).toBe(2);
    expect(recovered.investigation?.source).toBe('strands');
    const leaseAfter = await store.getInvestigationWakeLease(rev2.incidentId, 2);
    expect(leaseAfter?.status).toBe('COMPLETED');
  });
});
