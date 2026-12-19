import type {
  CloudWatchMetricDataQuery,
  CloudWatchMetricsClient,
} from '@credit-guard/collectors';

/**
 * FR-26: Credit Guard's own operating cost, measured from the Guard's real
 * CloudWatch usage metrics and priced with an explicit, versioned list-rate
 * table. Values are list prices before Free Tier, credits, or discounts.
 *
 * Measured meters come from AWS/Lambda, AWS/States, AWS/DynamoDB, AWS/SNS,
 * AWS/Bedrock, and AWS/ApiGateway metrics. Step Functions state transitions are
 * counted from execution history when a counter is supplied. CloudWatch
 * GetMetricData usage is modeled (metrics requested per investigator run) and
 * labeled as such. A meter whose metric query is not Complete is reported as
 * unknown, never zero; a Complete query with no datapoints means no usage.
 */

export const GUARD_OPERATING_RATES_V1 = {
  priceVersion: 'guard-ops-list-us-east-1-v1',
  region: 'us-east-1',
  note: 'Public on-demand list prices, us-east-1, before Free Tier/credits. Verify against aws.amazon.com/<service>/pricing before quoting.',
  lambdaRequestUsd: 0.0000002,
  lambdaGbSecondUsd: 0.0000166667,
  stepFunctionsStandardTransitionUsd: 0.000025,
  dynamoDbWriteRequestUnitUsd: 0.000000625,
  dynamoDbReadRequestUnitUsd: 0.000000125,
  snsPublishUsd: 0.0000005,
  snsEmailNotificationUsd: 0.00002,
  bedrockNovaMicroInputPer1kUsd: 0.000035,
  bedrockNovaMicroOutputPer1kUsd: 0.00014,
  httpApiRequestUsd: 0.000001,
  cloudWatchMetricRequestedUsd: 0.00001,
} as const;

export type GuardOperatingRates = typeof GUARD_OPERATING_RATES_V1;

export interface GuardWorkerFunction {
  readonly functionName: string;
  readonly memoryMb: number;
}

export interface GuardOperatingCostResources {
  readonly workerFunctions: readonly GuardWorkerFunction[];
  readonly stateMachineArn?: string | null;
  readonly tableName?: string | null;
  readonly topicName?: string | null;
  readonly bedrockModelId?: string | null;
  readonly httpApiId?: string | null;
  readonly investigatorFunctionName?: string | null;
}

export type GuardMeterProvenance = 'measured' | 'counted' | 'modeled' | 'unknown';

export interface GuardMeterLine {
  readonly service: string;
  readonly meter: string;
  readonly quantity: number | null;
  readonly unit: string;
  readonly costUsd: number | null;
  readonly provenance: GuardMeterProvenance;
  readonly note?: string;
}

export interface GuardOperatingCostReport {
  readonly schemaVersion: 'guard-operating-cost-v1';
  readonly windowStartUtc: string;
  readonly windowEndUtc: string;
  readonly windowHours: number;
  readonly priceVersion: string;
  readonly lines: readonly GuardMeterLine[];
  readonly knownTotalUsd: number;
  readonly unknownMeters: readonly string[];
  readonly projectedMonthlyUsd: number;
  readonly targetMonthlyUsd: number;
  readonly withinTarget: boolean | null;
  readonly coverage: 'complete' | 'partial';
  readonly rateNote: string;
}

export interface StepFunctionsTransitionCounter {
  countStateTransitions(params: {
    readonly stateMachineArn: string;
    readonly startUtc: string;
    readonly endUtc: string;
  }): Promise<number>;
}

/** Metrics the scheduled investigator requests from CloudWatch per run (Lambda usage + queue snapshot). */
export const INVESTIGATOR_METRICS_REQUESTED_PER_RUN = 6;

const round6 = (n: number): number => Number(n.toFixed(6));

function safeId(prefix: string, index: number): string {
  return `${prefix}_${index}`;
}

interface MetricSpec {
  readonly id: string;
  readonly namespace: string;
  readonly metricName: string;
  readonly dimensions: readonly { Name: string; Value: string }[];
}

async function sumMetrics(params: {
  readonly metricsClient: CloudWatchMetricsClient;
  readonly specs: readonly MetricSpec[];
  readonly startUtc: string;
  readonly endUtc: string;
}): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>();
  if (params.specs.length === 0) return out;
  const startMs = Date.parse(params.startUtc);
  const endMs = Date.parse(params.endUtc);
  const period = Math.max(60, Math.ceil((endMs - startMs) / 1000 / 60) * 60);
  for (let i = 0; i < params.specs.length; i += 400) {
    const chunk = params.specs.slice(i, i + 400);
    const queries: CloudWatchMetricDataQuery[] = chunk.map((s) => ({
      Id: s.id,
      MetricStat: {
        Metric: { Namespace: s.namespace, MetricName: s.metricName, Dimensions: s.dimensions },
        Period: period,
        Stat: 'Sum',
      },
      ReturnData: true,
    }));
    const sums = new Map<string, number>();
    const complete = new Set<string>();
    const seenNonComplete = new Set<string>();
    let nextToken: string | undefined;
    do {
      const res = await params.metricsClient.getMetricData({
        MetricDataQueries: queries,
        StartTime: new Date(startMs),
        EndTime: new Date(endMs),
        ...(nextToken ? { NextToken: nextToken } : {}),
      });
      for (const r of res.MetricDataResults ?? []) {
        if (!r.Id) continue;
        if (r.StatusCode === 'Complete') complete.add(r.Id);
        else seenNonComplete.add(r.Id);
        const total = (r.Values ?? []).reduce(
          (acc, v) => (Number.isFinite(v) && v >= 0 ? acc + v : acc),
          0,
        );
        sums.set(r.Id, (sums.get(r.Id) ?? 0) + total);
      }
      nextToken = res.NextToken;
    } while (nextToken);
    for (const s of chunk) {
      out.set(
        s.id,
        complete.has(s.id) && !seenNonComplete.has(s.id) ? (sums.get(s.id) ?? 0) : null,
      );
    }
  }
  return out;
}

export async function collectGuardOperatingCost(params: {
  readonly metricsClient: CloudWatchMetricsClient;
  readonly resources: GuardOperatingCostResources;
  readonly windowStartUtc: string;
  readonly windowEndUtc: string;
  readonly targetMonthlyUsd: number;
  readonly transitionCounter?: StepFunctionsTransitionCounter;
  readonly rates?: GuardOperatingRates;
}): Promise<GuardOperatingCostReport> {
  const rates = params.rates ?? GUARD_OPERATING_RATES_V1;
  const r = params.resources;
  const startMs = Date.parse(params.windowStartUtc);
  const endMs = Date.parse(params.windowEndUtc);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    throw new Error('Guard operating cost window must be a valid, positive UTC interval');
  }
  const windowHours = (endMs - startMs) / 3_600_000;

  const specs: MetricSpec[] = [];
  r.workerFunctions.forEach((fn, i) => {
    const dims = [{ Name: 'FunctionName', Value: fn.functionName }];
    specs.push({ id: safeId('inv', i), namespace: 'AWS/Lambda', metricName: 'Invocations', dimensions: dims });
    specs.push({ id: safeId('dur', i), namespace: 'AWS/Lambda', metricName: 'Duration', dimensions: dims });
  });
  if (r.stateMachineArn) {
    specs.push({
      id: 'sfn_started',
      namespace: 'AWS/States',
      metricName: 'ExecutionsStarted',
      dimensions: [{ Name: 'StateMachineArn', Value: r.stateMachineArn }],
    });
  }
  if (r.tableName) {
    const dims = [{ Name: 'TableName', Value: r.tableName }];
    specs.push({ id: 'ddb_wcu', namespace: 'AWS/DynamoDB', metricName: 'ConsumedWriteCapacityUnits', dimensions: dims });
    specs.push({ id: 'ddb_rcu', namespace: 'AWS/DynamoDB', metricName: 'ConsumedReadCapacityUnits', dimensions: dims });
  }
  if (r.topicName) {
    const dims = [{ Name: 'TopicName', Value: r.topicName }];
    specs.push({ id: 'sns_pub', namespace: 'AWS/SNS', metricName: 'NumberOfMessagesPublished', dimensions: dims });
    specs.push({ id: 'sns_del', namespace: 'AWS/SNS', metricName: 'NumberOfNotificationsDelivered', dimensions: dims });
  }
  if (r.bedrockModelId) {
    const dims = [{ Name: 'ModelId', Value: r.bedrockModelId }];
    specs.push({ id: 'br_in', namespace: 'AWS/Bedrock', metricName: 'InputTokenCount', dimensions: dims });
    specs.push({ id: 'br_out', namespace: 'AWS/Bedrock', metricName: 'OutputTokenCount', dimensions: dims });
  }
  if (r.httpApiId) {
    specs.push({
      id: 'api_count',
      namespace: 'AWS/ApiGateway',
      metricName: 'Count',
      dimensions: [{ Name: 'ApiId', Value: r.httpApiId }],
    });
  }

  const sums = await sumMetrics({
    metricsClient: params.metricsClient,
    specs,
    startUtc: params.windowStartUtc,
    endUtc: params.windowEndUtc,
  });
  const get = (id: string): number | null => (sums.has(id) ? (sums.get(id) ?? null) : null);

  const lines: GuardMeterLine[] = [];
  const priced = (
    service: string,
    meter: string,
    quantity: number | null,
    unit: string,
    rate: number,
    provenance: Exclude<GuardMeterProvenance, 'unknown'>,
    note?: string,
  ): void => {
    lines.push({
      service,
      meter,
      quantity: quantity === null ? null : round6(quantity),
      unit,
      costUsd: quantity === null ? null : round6(quantity * rate),
      provenance: quantity === null ? 'unknown' : provenance,
      ...(note ? { note } : {}),
    });
  };

  let invocations: number | null = 0;
  let gbSeconds: number | null = 0;
  r.workerFunctions.forEach((fn, i) => {
    const inv = get(safeId('inv', i));
    const durMs = get(safeId('dur', i));
    invocations = invocations === null || inv === null ? null : invocations + inv;
    gbSeconds =
      gbSeconds === null || durMs === null ? null : gbSeconds + (durMs / 1000) * (fn.memoryMb / 1024);
  });
  priced('Lambda', 'worker requests', invocations, 'requests', rates.lambdaRequestUsd, 'measured',
    `${r.workerFunctions.length} Guard worker functions`);
  priced('Lambda', 'worker compute', gbSeconds, 'GB-seconds', rates.lambdaGbSecondUsd, 'measured',
    'Duration sum x configured memory');

  if (r.stateMachineArn) {
    let transitions: number | null = null;
    let note = 'Counted from execution history';
    if (params.transitionCounter) {
      try {
        transitions = await params.transitionCounter.countStateTransitions({
          stateMachineArn: r.stateMachineArn,
          startUtc: params.windowStartUtc,
          endUtc: params.windowEndUtc,
        });
      } catch {
        transitions = null;
        note = 'Execution history unavailable';
      }
    } else {
      note = `No transition counter; ${get('sfn_started') ?? 'unknown'} executions started`;
    }
    priced('Step Functions', 'standard state transitions', transitions, 'transitions',
      rates.stepFunctionsStandardTransitionUsd, 'counted', note);
  }
  if (r.tableName) {
    priced('DynamoDB', 'write request units', get('ddb_wcu'), 'WRU', rates.dynamoDbWriteRequestUnitUsd, 'measured');
    priced('DynamoDB', 'read request units', get('ddb_rcu'), 'RRU', rates.dynamoDbReadRequestUnitUsd, 'measured');
  }
  if (r.topicName) {
    priced('SNS', 'publishes', get('sns_pub'), 'requests', rates.snsPublishUsd, 'measured');
    priced('SNS', 'email notifications', get('sns_del'), 'notifications', rates.snsEmailNotificationUsd, 'measured');
  }
  if (r.bedrockModelId) {
    const tin = get('br_in');
    const tout = get('br_out');
    priced('Bedrock', `${r.bedrockModelId} input tokens`, tin === null ? null : tin / 1000, '1k tokens',
      rates.bedrockNovaMicroInputPer1kUsd, 'measured',
      'Account-wide ModelId metric: includes any non-Guard calls to this model');
    priced('Bedrock', `${r.bedrockModelId} output tokens`, tout === null ? null : tout / 1000, '1k tokens',
      rates.bedrockNovaMicroOutputPer1kUsd, 'measured');
  }
  if (r.httpApiId) {
    priced('API Gateway', 'HTTP API requests', get('api_count'), 'requests', rates.httpApiRequestUsd, 'measured');
  }
  if (r.investigatorFunctionName) {
    const idx = r.workerFunctions.findIndex((f) => f.functionName === r.investigatorFunctionName);
    const runs = idx >= 0 ? get(safeId('inv', idx)) : null;
    priced('CloudWatch', 'GetMetricData metrics requested', runs === null ? null : runs * INVESTIGATOR_METRICS_REQUESTED_PER_RUN,
      'metrics', rates.cloudWatchMetricRequestedUsd, 'modeled',
      `${INVESTIGATOR_METRICS_REQUESTED_PER_RUN} metrics per measured investigator run`);
  }

  const unknownMeters = lines.filter((l) => l.costUsd === null).map((l) => `${l.service}: ${l.meter}`);
  const knownTotalUsd = round6(lines.reduce((acc, l) => acc + (l.costUsd ?? 0), 0));
  const projectedMonthlyUsd = round6((knownTotalUsd / windowHours) * 730);
  const coverage = unknownMeters.length === 0 ? 'complete' : 'partial';
  return {
    schemaVersion: 'guard-operating-cost-v1',
    windowStartUtc: new Date(startMs).toISOString(),
    windowEndUtc: new Date(endMs).toISOString(),
    windowHours: round6(windowHours),
    priceVersion: rates.priceVersion,
    lines,
    knownTotalUsd,
    unknownMeters,
    projectedMonthlyUsd,
    targetMonthlyUsd: params.targetMonthlyUsd,
    withinTarget: coverage === 'complete' ? projectedMonthlyUsd <= params.targetMonthlyUsd : null,
    coverage,
    rateNote: rates.note,
  };
}
