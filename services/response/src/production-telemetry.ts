import { GetQueueAttributesCommand, SQSClient } from '@aws-sdk/client-sqs';
import {
  collectLambdaCloudWatchUsage,
  collectLambdaConfiguration,
  createSdkScopeExecutor,
  type CloudWatchMetricsClient,
  type LambdaConfigClient,
  type StsCallerIdentityClientFactory,
} from '@credit-guard/collectors';
import {
  AccountAliasSchema,
  AwsRegionSchema,
  ContractValidationError,
  FollowUpQueueSampleSchema,
  FollowUpTelemetrySampleSchema,
  NonEmptyIdSchema,
  parseWithBoundary,
  SCHEMA_VERSION_V1,
  UtcTimestampSchema,
  type FollowUpQueueSample,
  type FollowUpTelemetrySample,
  type PriceCatalog,
  QueueSnapshotSchema,
  type QueueSnapshot,
} from '@credit-guard/contracts';
import { z } from 'zod';
import type { DynamoDbResponseStore } from './dynamodb-store.js';

export interface SqsQueueAttributesOutput {
  readonly approximateNumberOfMessages: number | null;
  readonly approximateAgeOfOldestMessageSeconds: number | null;
  /** In-flight (received, not yet deleted) messages; optional for older fakes. */
  readonly approximateNumberOfMessagesNotVisible?: number | null;
  readonly observedAtUtc: string;
}

export interface SqsQueueHealthClient {
  getQueueAttributes(input: {
    readonly queueUrl: string;
    readonly observedAtUtc: string;
  }): Promise<SqsQueueAttributesOutput>;
}

export function createAwsSdkSqsQueueHealthClient(params: {
  readonly region: string;
  readonly expectedAwsAccountId: string;
  readonly sdkClient?: SQSClient;
  readonly stsClientFactory?: StsCallerIdentityClientFactory;
}): SqsQueueHealthClient {
  const region = parseWithBoundary('region', AwsRegionSchema, params.region);
  const expectedAwsAccountId = parseWithBoundary(
    'expectedAwsAccountId',
    z.string().regex(/^\d{12}$/),
    params.expectedAwsAccountId,
  );
  const sdkClient = params.sdkClient ?? new SQSClient({ region, maxAttempts: 2 });
  const executeScoped = createSdkScopeExecutor({
    sdkClient: sdkClient as unknown as { readonly config: Record<string, unknown> },
    clientName: 'SqsQueueHealthClient',
    expectedRegion: region,
    expectedAwsAccountId,
    maxAttempts: 2,
    stsClientFactory: params.stsClientFactory,
  });

  return {
    async getQueueAttributes(input) {
      return executeScoped(async () => {
        const res = await sdkClient.send(
          new GetQueueAttributesCommand({
            QueueUrl: input.queueUrl,
            AttributeNames: [
              'ApproximateNumberOfMessages',
              'ApproximateNumberOfMessagesNotVisible',
              'ApproximateNumberOfMessagesDelayed',
            ],
          }),
        );
        const attrs = res.Attributes as Record<string, string | undefined> | undefined;
        const msgRaw = attrs?.['ApproximateNumberOfMessages'];
        const ageRaw = attrs?.['ApproximateAgeOfOldestMessage'];
        const inFlightRaw = attrs?.['ApproximateNumberOfMessagesNotVisible'];
        const msgs = msgRaw !== undefined && /^\d+$/.test(msgRaw) ? Number(msgRaw) : null;
        const age = ageRaw !== undefined && /^\d+$/.test(ageRaw) ? Number(ageRaw) : null;
        const inFlight =
          inFlightRaw !== undefined && /^\d+$/.test(inFlightRaw) ? Number(inFlightRaw) : null;
        return {
          approximateNumberOfMessages: msgs,
          approximateAgeOfOldestMessageSeconds: age,
          approximateNumberOfMessagesNotVisible: inFlight,
          observedAtUtc: input.observedAtUtc,
        };
      });
    },
  };
}

export const ProductionTelemetryConfigSchema = z
  .object({
    productionMode: z.boolean(),
    accountAlias: AccountAliasSchema,
    expectedAwsAccountId: z.string().regex(/^\d{12}$/),
    region: AwsRegionSchema,
    resourceId: NonEmptyIdSchema,
    functionName: NonEmptyIdSchema,
    maxMetricAgeSeconds: z.number().int().positive(),
    maxQueueAgeSeconds: z.number().int().positive(),
    queueUrl: z.string().min(1).nullable(),
  })
  .strict();

export type ProductionTelemetryConfig = z.infer<typeof ProductionTelemetryConfigSchema>;

export function assertProductionModeConfiguration(params: {
  readonly productionMode: boolean;
  readonly isSyntheticPayload?: boolean;
  readonly usesFixedDemoClock?: boolean;
}): void {
  if (!params.productionMode) {
    return;
  }
  if (params.isSyntheticPayload) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'ProductionModeViolation',
      'Synthetic fixture payloads are forbidden when productionMode=true',
      [{ path: 'isSyntheticPayload', message: 'Synthetic data disallowed in production mode' }],
    );
  }
  if (params.usesFixedDemoClock) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'ProductionModeViolation',
      'Fixed demo timestamps are forbidden when productionMode=true; use service clock',
      [{ path: 'usesFixedDemoClock', message: 'Fixed demo clock disallowed in production mode' }],
    );
  }
}

export interface LiveTelemetryCollectionResult {
  readonly provenance: 'aws-live';
  readonly telemetrySample: FollowUpTelemetrySample | null;
  readonly queueSample: FollowUpQueueSample | null;
  readonly warnings: readonly string[];
}

function resolveLambdaRatesFromCatalog(
  catalog: PriceCatalog,
  region: string,
  architecture: 'x86_64' | 'arm64',
): { readonly requestRatePerMillionUsd: number; readonly gbSecondRateUsd: number } | null {
  const reqRate = catalog.rates.find(
    (r) => r.region === region && r.unit === 'requests',
  );
  const durRate = catalog.rates.find(
    (r) =>
      r.region === region &&
      r.unit === 'gb-seconds' &&
      (r.dimensions?.architecture === undefined || r.dimensions.architecture === architecture),
  );
  if (!reqRate || !durRate) {
    return null;
  }
  const requestRatePerMillionUsd =
    (Number(reqRate.ratePerUnitDivisorUsd) * 1_000_000) / reqRate.unitDivisor;
  const gbSecondRateUsd = Number(durRate.ratePerUnitDivisorUsd) / durRate.unitDivisor;
  return { requestRatePerMillionUsd, gbSecondRateUsd };
}

/**
 * Collects live CloudWatch usage, Lambda configuration, and SQS queue health using
 * trusted `WorkloadIntent`, `PriceCatalog`, and persisted queue history in `store`.
 * Requires two comparable queue observations before classifying non-zero queues as `'draining'`.
 */
export async function collectLiveFollowUpTelemetry(params: {
  readonly config: ProductionTelemetryConfig;
  readonly store: DynamoDbResponseStore;
  readonly priceCatalog: PriceCatalog;
  readonly metricsClient: CloudWatchMetricsClient;
  readonly lambdaConfigClient: LambdaConfigClient;
  readonly sqsClient?: SqsQueueHealthClient | null;
  readonly windowStartUtc: string;
  readonly windowEndUtc: string;
  readonly serviceClock: () => string;
  readonly persistTelemetrySample?: boolean;
}): Promise<LiveTelemetryCollectionResult> {
  const cfg = ProductionTelemetryConfigSchema.parse(params.config);
  const nowUtc = parseWithBoundary('nowUtc', UtcTimestampSchema, params.serviceClock());
  const startUtc = parseWithBoundary('windowStartUtc', UtcTimestampSchema, params.windowStartUtc);
  const endUtc = parseWithBoundary('windowEndUtc', UtcTimestampSchema, params.windowEndUtc);
  const intervalSeconds = Math.max(
    1,
    Math.floor((Date.parse(endUtc) - Date.parse(startUtc)) / 1000),
  );
  const warnings: string[] = [];

  const intent = await params.store.getTrustedWorkloadIntent(
    cfg.accountAlias,
    cfg.region,
    cfg.resourceId,
  );
  if (!intent) {
    return {
      provenance: 'aws-live',
      telemetrySample: null,
      queueSample: null,
      warnings: [`Trusted WorkloadIntent missing for ${cfg.accountAlias}/${cfg.region}/${cfg.resourceId}`],
    };
  }

  let telemetrySample: FollowUpTelemetrySample | null = null;
  try {
    const lambdaCfg = await collectLambdaConfiguration({
      client: params.lambdaConfigClient,
      accountAlias: cfg.accountAlias,
      region: cfg.region,
      functionName: cfg.functionName,
      resourceId: cfg.resourceId,
      collectedAtUtc: nowUtc,
      expectedAwsAccountId: cfg.expectedAwsAccountId,
      isSynthetic: false,
    });
    const rates = resolveLambdaRatesFromCatalog(
      params.priceCatalog,
      cfg.region,
      lambdaCfg.architecture,
    );
    if (!rates) {
      warnings.push(
        `Missing regional Lambda pricing rates in catalog '${params.priceCatalog.priceVersion}' for ${cfg.region}/${lambdaCfg.architecture}`,
      );
    } else {
      const periodSeconds = Math.max(60, Math.floor(Math.min(300, intervalSeconds) / 60) * 60);
      const usageBatch = await collectLambdaCloudWatchUsage({
        client: params.metricsClient,
        target: {
          schemaVersion: SCHEMA_VERSION_V1,
          accountAlias: cfg.accountAlias,
          region: cfg.region,
          functionName: cfg.functionName,
          resourceId: cfg.resourceId,
          architecture: lambdaCfg.architecture,
          allocatedMemoryMb: lambdaCfg.allocatedMemoryMb,
          triggerType: intent.triggerType,
        },
        queryWindow: { startUtc, endUtc },
        periodSeconds,
        collectedAtUtc: nowUtc,
        isSynthetic: false,
      });

      const totalRequests = usageBatch.observations
        .filter((o) => o.meter === 'lambda-requests')
        .reduce((acc, o) => acc + o.quantity, 0);
      const totalDurationMs = usageBatch.observations
        .filter((o) => o.meter === 'lambda-duration')
        .reduce((acc, o) => acc + o.quantity, 0);

      const memoryMb = lambdaCfg.allocatedMemoryMb;
      const coverageComplete =
        usageBatch.coverage.queryStatus === 'complete' &&
        usageBatch.coverage.missingMeters.length === 0 &&
        memoryMb > 0;

      if (usageBatch.coverage.missingMeters.length > 0) {
        warnings.push(`Missing CloudWatch meters: ${usageBatch.coverage.missingMeters.join(', ')}`);
      }

      const gbSeconds = (totalDurationMs / 1000) * (memoryMb / 1024);
      const intervalCostUsd =
        (totalRequests / 1_000_000) * rates.requestRatePerMillionUsd +
        gbSeconds * rates.gbSecondRateUsd;
      const hourlyBurnUsd = (intervalCostUsd * 3600) / intervalSeconds;

      telemetrySample = FollowUpTelemetrySampleSchema.parse({
        accountAlias: cfg.accountAlias,
        region: cfg.region,
        resourceId: cfg.resourceId,
        observedAtUtc: nowUtc,
        windowEndUtc: endUtc,
        intervalDurationSeconds: intervalSeconds,
        maxAgeSeconds: cfg.maxMetricAgeSeconds,
        coverageStatus: coverageComplete ? 'complete' : 'partial',
        hourlyBurnUsd,
        requestsPerMinute: (totalRequests * 60) / intervalSeconds,
      });
      if (params.persistTelemetrySample !== false) {
        await params.store.putLiveTelemetrySample(telemetrySample);
      }
    }
  } catch (err) {
    warnings.push(
      `Live CloudWatch/Lambda telemetry unavailable: ${err instanceof Error ? err.message : String(err)}`,
    );
    telemetrySample = null;
  }

  let queueSample: FollowUpQueueSample | null = null;
  if (cfg.queueUrl && params.sqsClient) {
    try {
      const q = await params.sqsClient.getQueueAttributes({
        queueUrl: cfg.queueUrl,
        observedAtUtc: nowUtc,
      });
      let ageSeconds = q.approximateAgeOfOldestMessageSeconds;
      if (ageSeconds === null) {
        // Real SQS GetQueueAttributes cannot supply ApproximateAgeOfOldestMessage;
        // query CloudWatch AWS/SQS over the settled window for the trusted QueueName.
        const queueNameMatch = cfg.queueUrl.match(/\/([^/?#]+)$/);
        const queueName = queueNameMatch?.[1] ?? null;
        if (queueName) {
          try {
            const cwRes = await params.metricsClient.getMetricData({
              StartTime: new Date(startUtc),
              EndTime: new Date(endUtc),
              MetricDataQueries: [
                {
                  Id: 'sqs_oldest_age',
                  MetricStat: {
                    Metric: {
                      Namespace: 'AWS/SQS',
                      MetricName: 'ApproximateAgeOfOldestMessage',
                      Dimensions: [{ Name: 'QueueName', Value: queueName }],
                    },
                    Period: Math.max(60, Math.floor(Math.min(300, intervalSeconds) / 60) * 60),
                    Stat: 'Maximum',
                  },
                  ReturnData: true,
                },
              ],
            });
            const series = cwRes.MetricDataResults?.find((r) => r.Id === 'sqs_oldest_age');
            if (
              series &&
              series.StatusCode === 'Complete' &&
              Array.isArray(series.Values) &&
              series.Values.length > 0
            ) {
              const latestVal = series.Values[series.Values.length - 1];
              if (typeof latestVal === 'number' && Number.isFinite(latestVal) && latestVal >= 0) {
                ageSeconds = Math.round(latestVal);
              }
            } else {
              warnings.push('CloudWatch AWS/SQS ApproximateAgeOfOldestMessage missing or incomplete.');
            }
          } catch (err) {
            warnings.push(
              `CloudWatch AWS/SQS ApproximateAgeOfOldestMessage query failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      }

      if (q.approximateNumberOfMessages !== null && ageSeconds !== null) {
        const prevSamples = await params.store.getRecentLiveQueueSamples(
          cfg.accountAlias,
          cfg.region,
          cfg.resourceId,
          1,
        );
        const prev = prevSamples[prevSamples.length - 1] ?? null;

        let backlogTrend: FollowUpQueueSample['backlogTrend'];
        if (q.approximateNumberOfMessages === 0) {
          backlogTrend = 'draining';
        } else if (!prev) {
          // Cannot claim draining on a non-empty queue from a single uncompared snapshot!
          backlogTrend = 'growing';
          warnings.push('Single non-zero queue sample without prior comparable sample; marking growing.');
        } else if (
          ageSeconds > prev.oldestItemAgeSeconds ||
          q.approximateNumberOfMessages >= prev.queuedItems
        ) {
          backlogTrend = 'growing';
        } else {
          backlogTrend = 'draining';
        }

        queueSample = FollowUpQueueSampleSchema.parse({
          accountAlias: cfg.accountAlias,
          region: cfg.region,
          resourceId: cfg.resourceId,
          queuedItems: q.approximateNumberOfMessages,
          oldestItemAgeSeconds: ageSeconds,
          backlogTrend,
          observedAtUtc: q.observedAtUtc,
          maxAgeSeconds: cfg.maxQueueAgeSeconds,
        });
        await params.store.putLiveQueueSample(queueSample);
      } else {
        warnings.push('Live SQS attributes or CloudWatch ApproximateAgeOfOldestMessage incomplete; missing values distinguished from zero.');
      }
    } catch (err) {
      warnings.push(
        `Live SQS queue telemetry unavailable: ${err instanceof Error ? err.message : String(err)}`,
      );
      queueSample = null;
    }
  }

  return {
    provenance: 'aws-live',
    telemetrySample,
    queueSample,
    warnings,
  };
}

/**
 * Live SQS queue-health snapshot for the scheduled investigator. The detector
 * requires fresh queue evidence before proposing a pause on an SQS-triggered
 * function. Missing values stay missing (null snapshot); a queue with zero
 * visible and zero in-flight messages has an oldest-message age of exactly 0.
 */
export async function collectLiveQueueSnapshot(params: {
  readonly sqsClient: SqsQueueHealthClient;
  readonly metricsClient: CloudWatchMetricsClient;
  readonly queueUrl: string;
  readonly queueName: string;
  readonly arrivalWindow: { readonly startUtc: string; readonly endUtc: string };
  readonly nowUtc: string;
  readonly maxAgeSeconds: number;
}): Promise<{ readonly snapshot: QueueSnapshot | null; readonly warnings: readonly string[] }> {
  const warnings: string[] = [];
  const nowMs = Date.parse(params.nowUtc);
  const q = await params.sqsClient.getQueueAttributes({
    queueUrl: params.queueUrl,
    observedAtUtc: params.nowUtc,
  });
  if (q.approximateNumberOfMessages === null) {
    return { snapshot: null, warnings: ['Live SQS ApproximateNumberOfMessages unavailable.'] };
  }
  const inFlight = q.approximateNumberOfMessagesNotVisible ?? null;

  let ageSeconds: number | null = q.approximateAgeOfOldestMessageSeconds;
  if (ageSeconds === null && q.approximateNumberOfMessages === 0 && inFlight === 0) {
    ageSeconds = 0;
  }
  if (ageSeconds === null) {
    const res = await params.metricsClient.getMetricData({
      StartTime: new Date(nowMs - 10 * 60_000),
      EndTime: new Date(nowMs),
      MetricDataQueries: [
        {
          Id: 'sqs_oldest_age',
          MetricStat: {
            Metric: {
              Namespace: 'AWS/SQS',
              MetricName: 'ApproximateAgeOfOldestMessage',
              Dimensions: [{ Name: 'QueueName', Value: params.queueName }],
            },
            Period: 60,
            Stat: 'Maximum',
          },
          ReturnData: true,
        },
      ],
    });
    const series = res.MetricDataResults?.find((r) => r.Id === 'sqs_oldest_age');
    const values = series && series.StatusCode === 'Complete' ? series.Values ?? [] : [];
    const latest = values.length > 0 ? values[0] : undefined;
    if (typeof latest === 'number' && Number.isFinite(latest) && latest >= 0) {
      ageSeconds = Math.round(latest);
    } else {
      warnings.push('CloudWatch AWS/SQS ApproximateAgeOfOldestMessage missing for a non-empty queue.');
      return { snapshot: null, warnings };
    }
  }

  const startMs = Date.parse(params.arrivalWindow.startUtc);
  const endMs = Date.parse(params.arrivalWindow.endUtc);
  const windowSeconds = Math.max(60, Math.floor((endMs - startMs) / 60_000) * 60);
  const sent = await params.metricsClient.getMetricData({
    StartTime: new Date(startMs),
    EndTime: new Date(startMs + windowSeconds * 1000),
    MetricDataQueries: [
      {
        Id: 'sqs_sent',
        MetricStat: {
          Metric: {
            Namespace: 'AWS/SQS',
            MetricName: 'NumberOfMessagesSent',
            Dimensions: [{ Name: 'QueueName', Value: params.queueName }],
          },
          Period: windowSeconds,
          Stat: 'Sum',
        },
        ReturnData: true,
      },
    ],
  });
  const sentSeries = sent.MetricDataResults?.find((r) => r.Id === 'sqs_sent');
  const sentValues = sentSeries && sentSeries.StatusCode === 'Complete' ? sentSeries.Values ?? [] : [];
  const sentTotal = sentValues.reduce(
    (acc, v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? acc + v : acc),
    0,
  );
  if (sentValues.length === 0) {
    warnings.push('CloudWatch AWS/SQS NumberOfMessagesSent missing for the arrival window.');
    return { snapshot: null, warnings };
  }

  return {
    snapshot: QueueSnapshotSchema.parse({
      queueName: params.queueName,
      queuedItems: q.approximateNumberOfMessages + (inFlight ?? 0),
      oldestItemAgeSeconds: ageSeconds,
      arrivalRatePerMinute: Number((sentTotal / (windowSeconds / 60)).toFixed(4)),
      observedAtUtc: q.observedAtUtc,
      maxAgeSeconds: params.maxAgeSeconds,
    }),
    warnings,
  };
}
