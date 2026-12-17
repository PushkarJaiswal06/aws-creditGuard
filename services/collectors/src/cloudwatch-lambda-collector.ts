import { createHash } from 'node:crypto';
import {
  ContractValidationError,
  SCHEMA_VERSION_V1,
  UtcIntervalSchema,
  UtcTimestampSchema,
  canonicalJson,
  isValidUtcTimestamp,
  parseEvidence,
  parseLambdaCollectionResult,
  parseLambdaCollectorTarget,
  parseLambdaObservation,
  parseWithBoundary,
  type IncompleteBucketStatus,
  type IncompleteMetricBucket,
  type LambdaCollectionResult,
  type LambdaCollectorTarget,
  type LambdaMeter,
  type LambdaUsageObservation,
  type MeterCoverageStatus,
  type PartialMeterBucket,
  type UtcInterval,
} from '@credit-guard/contracts';
import {
  GetMetricDataOutputSchema,
  type CloudWatchMetricsClient,
  type CloudWatchStatusCode,
  type GetMetricDataInput,
  type GetMetricDataOutput,
} from './cloudwatch-client.js';

export const COLLECTOR_VERSION_V1 = 'cloudwatch-lambda-collector-v1.0.0';
export const DEFAULT_LAMBDA_SWEEP_PERIOD_SECONDS = 300;
export const DEFAULT_MAX_PAGES = 10;
export const DEFAULT_MAX_DATAPOINTS_PER_QUERY = 100;

const REQUIRED_LAMBDA_METERS: readonly LambdaMeter[] = ['lambda-requests', 'lambda-duration'];

interface MeterQuerySpec {
  readonly queryId: 'lambda_requests' | 'lambda_duration';
  readonly meter: LambdaMeter;
  readonly metricName: 'Invocations' | 'Duration';
  readonly unit: 'requests' | 'ms';
  readonly requiresInteger: boolean;
}

const METER_SPECS: readonly MeterQuerySpec[] = [
  {
    queryId: 'lambda_requests',
    meter: 'lambda-requests',
    metricName: 'Invocations',
    unit: 'requests',
    requiresInteger: true,
  },
  {
    queryId: 'lambda_duration',
    meter: 'lambda-duration',
    metricName: 'Duration',
    unit: 'ms',
    requiresInteger: false,
  },
];

const SPEC_BY_QUERY_ID = new Map<string, MeterQuerySpec>(
  METER_SPECS.map((spec) => [spec.queryId, spec]),
);

export interface CollectLambdaCloudWatchParams {
  readonly client: CloudWatchMetricsClient;
  readonly target: unknown;
  readonly queryWindow: UtcInterval;
  readonly collectedAtUtc: string;
  readonly periodSeconds?: number;
  readonly maxPages?: number;
  readonly maxDatapointsPerQuery?: number;
  readonly isSynthetic?: boolean;
}

interface ValidatedBucketSample {
  readonly startMs: number;
  readonly endMs: number;
  readonly interval: UtcInterval;
  readonly value: number;
}

interface MeterAggregationState {
  readonly spec: MeterQuerySpec;
  readonly samplesByStartMs: Map<number, ValidatedBucketSample>;
  readonly conflictedStartMs: Set<number>;
  readonly invalidBuckets: IncompleteMetricBucket[];
  lastStatusCode: CloudWatchStatusCode | null;
  hasErrorStatus: boolean;
  hasMalformedPair: boolean;
  errorMessages: string[];
  sawResult: boolean;
}

function sha256Hex(payload: unknown): string {
  return createHash('sha256').update(canonicalJson(payload)).digest('hex');
}

function parseDatapointTimestampMs(raw: Date | string): number | null {
  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (!isValidUtcTimestamp(raw)) {
    return null;
  }
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function buildMetricDataInput(params: {
  readonly target: LambdaCollectorTarget;
  readonly windowStartMs: number;
  readonly windowEndMs: number;
  readonly periodSeconds: number;
  readonly maxDatapoints: number;
  readonly nextToken?: string;
}): GetMetricDataInput {
  return {
    StartTime: new Date(params.windowStartMs),
    EndTime: new Date(params.windowEndMs),
    ScanBy: 'TimestampAscending',
    MaxDatapoints: params.maxDatapoints,
    ...(params.nextToken !== undefined ? { NextToken: params.nextToken } : {}),
    MetricDataQueries: METER_SPECS.map((spec) => ({
      Id: spec.queryId,
      ReturnData: true,
      MetricStat: {
        Period: params.periodSeconds,
        Stat: 'Sum',
        Metric: {
          Namespace: 'AWS/Lambda',
          MetricName: spec.metricName,
          Dimensions: [{ Name: 'FunctionName', Value: params.target.functionName }],
        },
      },
    })),
  };
}

function buildLambdaObservation(params: {
  readonly target: LambdaCollectorTarget;
  readonly spec: MeterQuerySpec;
  readonly sample: ValidatedBucketSample;
  readonly periodSeconds: number;
  readonly collectedAtUtc: string;
  readonly isSynthetic: boolean;
  readonly completeness?: 'complete' | 'partial';
}): LambdaUsageObservation {
  const { target, spec, sample, periodSeconds, collectedAtUtc, isSynthetic, completeness } = params;
  const observationHash = sha256Hex({
    accountAlias: target.accountAlias,
    region: target.region,
    resourceId: target.resourceId,
    meter: spec.meter,
    startUtc: sample.interval.startUtc,
    endUtc: sample.interval.endUtc,
  }).slice(0, 20);

  const sourceEventHash = sha256Hex({
    namespace: 'AWS/Lambda',
    region: target.region,
    functionName: target.functionName,
    meter: spec.meter,
    stat: 'Sum',
    periodSeconds,
    startUtc: sample.interval.startUtc,
    endUtc: sample.interval.endUtc,
  }).slice(0, 20);

  const dimensions: {
    architecture: LambdaCollectorTarget['architecture'];
    allocatedMemoryMb?: number;
    triggerType?: LambdaCollectorTarget['triggerType'];
  } = {
    architecture: target.architecture,
    ...(spec.unit === 'ms' ? { allocatedMemoryMb: target.allocatedMemoryMb } : {}),
    ...(target.triggerType !== undefined ? { triggerType: target.triggerType } : {}),
  };

  return parseLambdaObservation({
    schemaVersion: SCHEMA_VERSION_V1,
    observationKind: 'usage',
    observationId: `obs-cw-${observationHash}`,
    sourceEventId: `cw-sum-${sourceEventHash}`,
    source: 'cloudwatch-sweep',
    accountAlias: target.accountAlias,
    region: target.region,
    service: 'aws-lambda',
    resourceId: target.resourceId,
    interval: sample.interval,
    receivedAtUtc: collectedAtUtc,
    meter: spec.meter,
    unit: spec.unit,
    quantity: sample.value,
    dimensions,
    evidenceRefs: [
      `cw:AWS/Lambda:${spec.metricName}:Sum:${periodSeconds}s:${sample.interval.startUtc}/${sample.interval.endUtc}`,
    ],
    ...(completeness !== undefined ? { completeness } : {}),
    isSynthetic,
  });
}

function buildExpectedCompletedBuckets(
  windowStartMs: number,
  windowEndMs: number,
  collectedAtMs: number,
  periodMs: number,
): Map<number, UtcInterval> {
  const buckets = new Map<number, UtcInterval>();
  const effectiveEndMs = Math.min(windowEndMs, collectedAtMs);
  for (let startMs = windowStartMs; startMs + periodMs <= effectiveEndMs; startMs += periodMs) {
    const endMs = startMs + periodMs;
    buckets.set(startMs, {
      startUtc: new Date(startMs).toISOString(),
      endUtc: new Date(endMs).toISOString(),
    });
  }
  return buckets;
}

function createInitialMeterState(spec: MeterQuerySpec): MeterAggregationState {
  return {
    spec,
    samplesByStartMs: new Map<number, ValidatedBucketSample>(),
    conflictedStartMs: new Set<number>(),
    invalidBuckets: [],
    lastStatusCode: null,
    hasErrorStatus: false,
    hasMalformedPair: false,
    errorMessages: [],
    sawResult: false,
  };
}

interface IngestContext {
  readonly windowStartMs: number;
  readonly windowEndMs: number;
  readonly collectedAtMs: number;
  readonly periodMs: number;
  readonly queryWindow: UtcInterval;
  readonly unsettledByStartMs: Map<number, UtcInterval>;
}

function ingestMetricDataResult(
  result: NonNullable<GetMetricDataOutput['MetricDataResults']>[number],
  states: Map<LambdaMeter, MeterAggregationState>,
  ctx: IngestContext,
): number {
  const spec = result.Id !== undefined ? SPEC_BY_QUERY_ID.get(result.Id) : undefined;
  if (!spec) {
    return 0;
  }
  const state = states.get(spec.meter);
  if (!state) {
    return 0;
  }

  state.sawResult = true;
  if (result.StatusCode !== undefined) {
    state.lastStatusCode = result.StatusCode;
    if (result.StatusCode === 'InternalError' || result.StatusCode === 'Forbidden') {
      state.hasErrorStatus = true;
    }
  }
  for (const msg of result.Messages ?? []) {
    if (msg.Code || msg.Value) {
      state.errorMessages.push(`${msg.Code ?? 'MSG'}: ${msg.Value ?? ''}`.trim());
    }
  }

  const timestamps = result.Timestamps ?? [];
  const values = result.Values ?? [];
  if (timestamps.length !== values.length) {
    state.hasMalformedPair = true;
    state.hasErrorStatus = true;
    state.errorMessages.push(
      `Metric '${spec.metricName}' returned ${timestamps.length} timestamps vs ${values.length} values`,
    );
    return 0;
  }

  let duplicateSamplesCollapsed = 0;
  for (let i = 0; i < timestamps.length; i += 1) {
    const rawTs = timestamps[i];
    const rawVal = values[i];
    if (rawTs === undefined || rawVal === undefined) {
      continue;
    }
    const startMs = parseDatapointTimestampMs(rawTs);
    if (startMs === null) {
      state.hasMalformedPair = true;
      state.hasErrorStatus = true;
      state.errorMessages.push(`Malformed timestamp for ${spec.metricName} at index ${i}`);
      continue;
    }

    const endMs = startMs + ctx.periodMs;
    const interval: UtcInterval = {
      startUtc: new Date(startMs).toISOString(),
      endUtc: new Date(endMs).toISOString(),
    };

    if (startMs < ctx.windowStartMs || startMs >= ctx.windowEndMs) {
      state.invalidBuckets.push({
        interval,
        meter: spec.meter,
        statusCode: 'InvalidSample',
        reason: `Bucket [${interval.startUtc}, ${interval.endUtc}) falls outside queryWindow [${ctx.queryWindow.startUtc}, ${ctx.queryWindow.endUtc})`,
      });
      continue;
    }

    if (endMs > ctx.collectedAtMs || endMs > ctx.windowEndMs) {
      ctx.unsettledByStartMs.set(startMs, interval);
      continue;
    }

    const validNumber =
      Number.isFinite(rawVal) &&
      rawVal >= 0 &&
      (!spec.requiresInteger || Number.isSafeInteger(rawVal));
    if (!validNumber) {
      state.invalidBuckets.push({
        interval,
        meter: spec.meter,
        statusCode: 'InvalidSample',
        reason: `Invalid quantity ${String(rawVal)} for meter ${spec.meter}`,
      });
      continue;
    }

    if (state.conflictedStartMs.has(startMs)) {
      continue;
    }

    const existing = state.samplesByStartMs.get(startMs);
    if (existing !== undefined) {
      if (existing.value === rawVal) {
        duplicateSamplesCollapsed += 1;
      } else {
        state.samplesByStartMs.delete(startMs);
        state.conflictedStartMs.add(startMs);
        state.hasErrorStatus = true;
        state.invalidBuckets.push({
          interval,
          meter: spec.meter,
          statusCode: 'InvalidSample',
          reason: `Conflicting duplicate values (${existing.value} vs ${rawVal}) returned within sweep for ${spec.meter}`,
        });
      }
      continue;
    }

    state.samplesByStartMs.set(startMs, {
      startMs,
      endMs,
      interval,
      value: rawVal,
    });
  }

  return duplicateSamplesCollapsed;
}

function validateCollectParams(params: CollectLambdaCloudWatchParams): {
  readonly target: LambdaCollectorTarget;
  readonly queryWindow: UtcInterval;
  readonly collectedAtUtc: string;
  readonly periodSeconds: number;
  readonly maxPages: number;
  readonly maxDatapoints: number;
  readonly isSynthetic: boolean;
} {
  const target = parseLambdaCollectorTarget(params.target);
  const queryWindow = parseWithBoundary('queryWindow', UtcIntervalSchema, params.queryWindow);
  const collectedAtUtc = parseWithBoundary(
    'collectedAtUtc',
    UtcTimestampSchema,
    params.collectedAtUtc,
  );
  const periodSeconds = params.periodSeconds ?? DEFAULT_LAMBDA_SWEEP_PERIOD_SECONDS;
  if (!Number.isInteger(periodSeconds) || periodSeconds < 60 || periodSeconds % 60 !== 0) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'CollectLambdaCloudWatchParams',
      'periodSeconds must be a positive integer multiple of 60',
      [{ path: 'periodSeconds', message: 'Expected integer multiple of 60 seconds' }],
    );
  }
  const maxPages = params.maxPages ?? DEFAULT_MAX_PAGES;
  if (!Number.isInteger(maxPages) || maxPages <= 0) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'CollectLambdaCloudWatchParams',
      'maxPages must be a positive integer',
      [{ path: 'maxPages', message: 'Expected positive integer' }],
    );
  }
  const maxDatapoints = params.maxDatapointsPerQuery ?? DEFAULT_MAX_DATAPOINTS_PER_QUERY;
  if (!Number.isInteger(maxDatapoints) || maxDatapoints <= 0) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'CollectLambdaCloudWatchParams',
      'maxDatapointsPerQuery must be a positive integer',
      [{ path: 'maxDatapointsPerQuery', message: 'Expected positive integer' }],
    );
  }

  return {
    target,
    queryWindow,
    collectedAtUtc,
    periodSeconds,
    maxPages,
    maxDatapoints,
    isSynthetic: params.isSynthetic ?? false,
  };
}

export async function collectLambdaCloudWatchUsage(
  params: CollectLambdaCloudWatchParams,
): Promise<LambdaCollectionResult> {
  const {
    target,
    queryWindow,
    collectedAtUtc,
    periodSeconds,
    maxPages,
    maxDatapoints,
    isSynthetic,
  } = validateCollectParams(params);
  const windowStartMs = Date.parse(queryWindow.startUtc);
  const windowEndMs = Date.parse(queryWindow.endUtc);
  const collectedAtMs = Date.parse(collectedAtUtc);
  const periodMs = periodSeconds * 1000;

  const states = new Map<LambdaMeter, MeterAggregationState>(
    METER_SPECS.map((spec) => [spec.meter, createInitialMeterState(spec)]),
  );
  const unsettledByStartMs = new Map<number, UtcInterval>();
  const seenTokens = new Set<string>();
  const ingestCtx: IngestContext = {
    windowStartMs,
    windowEndMs,
    collectedAtMs,
    periodMs,
    queryWindow,
    unsettledByStartMs,
  };

  let pagesFetched = 0;
  let duplicateSamplesCollapsed = 0;
  let nextToken: string | undefined;
  let paginationTruncated = false;

  while (pagesFetched < maxPages) {
    const requestInput = buildMetricDataInput({
      target,
      windowStartMs,
      windowEndMs,
      periodSeconds,
      maxDatapoints,
      nextToken,
    });
    const rawOutput: GetMetricDataOutput = await params.client.getMetricData(requestInput);
    const output = parseWithBoundary('GetMetricDataOutput', GetMetricDataOutputSchema, rawOutput);
    pagesFetched += 1;

    for (const result of output.MetricDataResults ?? []) {
      duplicateSamplesCollapsed += ingestMetricDataResult(result, states, ingestCtx);
    }

    if (!output.NextToken) {
      nextToken = undefined;
      break;
    }
    if (seenTokens.has(output.NextToken)) {
      paginationTruncated = true;
      break;
    }
    seenTokens.add(output.NextToken);
    nextToken = output.NextToken;
    if (pagesFetched >= maxPages) {
      paginationTruncated = true;
      break;
    }
  }

  const completeObservations: LambdaUsageObservation[] = [];
  const incompleteObservations: LambdaUsageObservation[] = [];
  const incompleteBuckets: IncompleteMetricBucket[] = [];
  const completeSamplesByMeter = new Map<LambdaMeter, Map<number, ValidatedBucketSample>>();
  const blockedReasons: string[] = [];

  let anyMeterError = false;
  let anyMeterPartial = paginationTruncated;

  if (paginationTruncated) {
    blockedReasons.push(
      `CloudWatch GetMetricData pagination did not complete within maxPages=${maxPages}.`,
    );
  }

  for (const spec of METER_SPECS) {
    const state = states.get(spec.meter);
    const completeMap = new Map<number, ValidatedBucketSample>();
    completeSamplesByMeter.set(spec.meter, completeMap);
    if (!state) {
      continue;
    }

    incompleteBuckets.push(...state.invalidBuckets);
    if (state.invalidBuckets.length > 0) {
      anyMeterPartial = true;
      for (const b of state.invalidBuckets) {
        blockedReasons.push(b.reason);
      }
    }

    const effectiveStatus: IncompleteBucketStatus = paginationTruncated
      ? state.lastStatusCode === 'InternalError' || state.lastStatusCode === 'Forbidden'
        ? state.lastStatusCode
        : 'PaginationTruncated'
      : (state.lastStatusCode ?? 'Complete');

    const isError = state.hasErrorStatus;
    const isPartial =
      !isError &&
      (paginationTruncated || state.lastStatusCode === 'PartialData');

    if (isError) {
      anyMeterError = true;
      blockedReasons.push(
        `CloudWatch query '${spec.metricName}' failed with status '${effectiveStatus}'${state.errorMessages.length > 0 ? ` (${state.errorMessages.join('; ')})` : ''}.`,
      );
    } else if (isPartial) {
      anyMeterPartial = true;
      blockedReasons.push(
        `CloudWatch query '${spec.metricName}' returned incomplete status '${effectiveStatus}'.`,
      );
    }

    for (const [startMs, sample] of state.samplesByStartMs.entries()) {
      if (isError || isPartial) {
        const obs = buildLambdaObservation({
          target,
          spec,
          sample,
          periodSeconds,
          collectedAtUtc,
          isSynthetic,
          completeness: 'partial',
        });
        incompleteObservations.push(obs);
        incompleteBuckets.push({
          interval: sample.interval,
          meter: spec.meter,
          statusCode: effectiveStatus,
          reason: `Sample withheld from trusted observations due to CloudWatch status '${effectiveStatus}'.`,
        });
      } else {
        const obs = buildLambdaObservation({
          target,
          spec,
          sample,
          periodSeconds,
          collectedAtUtc,
          isSynthetic,
        });
        completeObservations.push(obs);
        completeMap.set(startMs, sample);
      }
    }
  }

  completeObservations.sort((a, b) => Date.parse(a.interval.startUtc) - Date.parse(b.interval.startUtc));
  incompleteObservations.sort(
    (a, b) => Date.parse(a.interval.startUtc) - Date.parse(b.interval.startUtc),
  );

  const expectedBuckets = buildExpectedCompletedBuckets(
    windowStartMs,
    windowEndMs,
    collectedAtMs,
    periodMs,
  );

  const allCompletedIntervalStarts = new Set<number>(expectedBuckets.keys());
  for (const obs of completeObservations) {
    allCompletedIntervalStarts.add(Date.parse(obs.interval.startUtc));
  }
  for (const obs of incompleteObservations) {
    allCompletedIntervalStarts.add(Date.parse(obs.interval.startUtc));
  }
  for (const inc of incompleteBuckets) {
    allCompletedIntervalStarts.add(Date.parse(inc.interval.startUtc));
  }

  const reqCompleteMap = completeSamplesByMeter.get('lambda-requests') ?? new Map();
  const durCompleteMap = completeSamplesByMeter.get('lambda-duration') ?? new Map();

  const completeBuckets: UtcInterval[] = [];
  const partialMeterBuckets: PartialMeterBucket[] = [];
  const missingBuckets: UtcInterval[] = [];

  for (const startMs of [...allCompletedIntervalStarts].sort((a, b) => a - b)) {
    const interval = expectedBuckets.get(startMs) ?? {
      startUtc: new Date(startMs).toISOString(),
      endUtc: new Date(startMs + periodMs).toISOString(),
    };
    const hasReq = reqCompleteMap.has(startMs);
    const hasDur = durCompleteMap.has(startMs);

    if (hasReq && hasDur) {
      completeBuckets.push(interval);
    } else if (hasReq || hasDur) {
      const presentMeters: LambdaMeter[] = hasReq ? ['lambda-requests'] : ['lambda-duration'];
      const missingMeters: LambdaMeter[] = hasReq ? ['lambda-duration'] : ['lambda-requests'];
      partialMeterBuckets.push({
        interval,
        presentMeters,
        missingMeters,
        reason: `Bucket [${interval.startUtc}, ${interval.endUtc}) has ${presentMeters.join(', ')} but is missing ${missingMeters.join(', ')}.`,
      });
    } else {
      const hasIncompleteRecord = incompleteBuckets.some(
        (b) => Date.parse(b.interval.startUtc) === startMs,
      );
      if (!hasIncompleteRecord) {
        missingBuckets.push(interval);
      }
    }
  }

  const unsettledBuckets = [...unsettledByStartMs.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, interval]) => interval);

  if (partialMeterBuckets.length > 0) {
    blockedReasons.push(
      `Partial meter coverage on ${partialMeterBuckets.length} bucket(s): ${partialMeterBuckets.map((b) => `${b.interval.startUtc} missing ${b.missingMeters.join('+')}`).join('; ')}.`,
    );
  }
  if (missingBuckets.length > 0) {
    blockedReasons.push(
      `Missing datapoints for both meters in ${missingBuckets.length} expected bucket(s): ${missingBuckets.map((b) => b.startUtc).join(', ')}.`,
    );
  }
  if (unsettledBuckets.length > 0 && completeBuckets.length === 0) {
    blockedReasons.push(
      `Excluded ${unsettledBuckets.length} unsettled in-progress bucket(s) ending after ${collectedAtUtc}.`,
    );
  }
  if (expectedBuckets.size === 0) {
    blockedReasons.push(
      `Query window [${queryWindow.startUtc}, ${queryWindow.endUtc}) contains zero completed ${periodSeconds}s buckets by ${collectedAtUtc}.`,
    );
  }

  const observedMeters = REQUIRED_LAMBDA_METERS.filter((m) =>
    completeObservations.some((o) => o.meter === m),
  );
  const missingMeters = REQUIRED_LAMBDA_METERS.filter((m) => !observedMeters.includes(m));

  const queryStatus: 'complete' | 'partial' | 'error' = anyMeterError
    ? 'error'
    : anyMeterPartial
      ? 'partial'
      : 'complete';

  let meterCoverageStatus: MeterCoverageStatus;
  if (completeBuckets.length === 0 && partialMeterBuckets.length === 0) {
    meterCoverageStatus = 'missing';
  } else if (
    partialMeterBuckets.length > 0 ||
    incompleteBuckets.length > 0 ||
    missingBuckets.length > 0 ||
    queryStatus !== 'complete' ||
    missingMeters.length > 0
  ) {
    meterCoverageStatus = 'partial';
  } else {
    meterCoverageStatus = 'complete';
  }

  let latestCompleteEndMs: number | null = null;
  for (const bucket of completeBuckets) {
    const endMs = Date.parse(bucket.endUtc);
    if (latestCompleteEndMs === null || endMs > latestCompleteEndMs) {
      latestCompleteEndMs = endMs;
    }
  }
  const collectionLagSeconds =
    latestCompleteEndMs !== null
      ? Math.max(0, Math.floor((collectedAtMs - latestCompleteEndMs) / 1000))
      : null;

  const coverage = {
    schemaVersion: SCHEMA_VERSION_V1,
    accountAlias: target.accountAlias,
    region: target.region,
    resourceId: target.resourceId,
    queryWindow,
    collectedAtUtc,
    periodSeconds,
    queryStatus,
    meterCoverageStatus,
    requiredMeters: [...REQUIRED_LAMBDA_METERS],
    observedMeters,
    missingMeters,
    expectedBucketCount: expectedBuckets.size,
    completeBucketCount: completeBuckets.length,
    completeBuckets,
    partialMeterBuckets,
    missingBuckets,
    unsettledBuckets,
    incompleteBuckets,
    pagesFetched,
    duplicateSamplesCollapsed,
    collectionLagSeconds,
    blockedReasons,
  };

  const evidenceHash = sha256Hex({
    target: {
      accountAlias: target.accountAlias,
      region: target.region,
      resourceId: target.resourceId,
    },
    queryWindow,
    collectedAtUtc,
    meterCoverageStatus,
    queryStatus,
    completeBucketCount: completeBuckets.length,
    obsIds: completeObservations.map((o) => o.observationId),
  }).slice(0, 16);

  const evidenceFreshnessStatus =
    completeObservations.length === 0 || meterCoverageStatus === 'missing' ? 'missing' : 'fresh';

  const evidence = parseEvidence({
    schemaVersion: SCHEMA_VERSION_V1,
    evidenceId: `evd-cw-${evidenceHash}`,
    accountAlias: target.accountAlias,
    region: target.region,
    resourceId: target.resourceId,
    kind: 'collector-sweep',
    sourceObservationIds: completeObservations.map((o) => o.observationId),
    summary: `CloudWatch sweep (${pagesFetched} page(s), ${duplicateSamplesCollapsed} duplicate sample(s) collapsed, ${unsettledBuckets.length} unsettled excluded): ${completeBuckets.length}/${expectedBuckets.size} complete paired bucket(s), meterCoverage=${meterCoverageStatus}, queryStatus=${queryStatus}`,
    measuredValue: `${completeBuckets.length}/${expectedBuckets.size} buckets (${meterCoverageStatus})`,
    unit: 'paired-buckets',
    window: queryWindow,
    freshness: {
      status: evidenceFreshnessStatus,
      observedAtUtc: latestCompleteEndMs !== null ? new Date(latestCompleteEndMs).toISOString() : null,
      evaluatedAtUtc: collectedAtUtc,
      maxAgeSeconds: 900,
      ageSeconds: collectionLagSeconds,
    },
    redactionLevel: 'sanitized',
  });

  return parseLambdaCollectionResult({
    schemaVersion: SCHEMA_VERSION_V1,
    collectorVersion: COLLECTOR_VERSION_V1,
    source: 'cloudwatch-sweep',
    isSynthetic,
    target,
    observations: completeObservations,
    incompleteObservations,
    coverage,
    evidence,
  });
}
