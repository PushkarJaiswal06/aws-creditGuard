import { SCHEMA_VERSION_V1, type LambdaCollectorTarget } from '@credit-guard/contracts';
import type { GetMetricDataOutput } from './cloudwatch-client.js';

export const WINTER_FEST_REHEARSAL_TARGET: LambdaCollectorTarget = {
  schemaVersion: SCHEMA_VERSION_V1,
  accountAlias: 'winter-fest-demo',
  region: 'us-east-1',
  functionName: 'winter-fest-rehearsal-clip-processor',
  resourceId: 'lambda:winter-fest-rehearsal-clip-processor',
  architecture: 'x86_64',
  allocatedMemoryMb: 1024,
  triggerType: 'sqs',
};

export function buildPaginatedSpikeGetMetricDataPages(params: {
  readonly baseHourUtc: string;
  readonly bucketCount?: number;
  readonly requestsPerBucket?: number;
  readonly durationMsPerBucket?: number;
  readonly includeDuplicateInPage2?: boolean;
  readonly includeUnsettledBucketAtEnd?: boolean;
}): GetMetricDataOutput[] {
  const startMs = Date.parse(params.baseHourUtc);
  const bucketCount = params.bucketCount ?? 3;
  const requests = params.requestsPerBucket ?? 50_000;
  const durationMs = params.durationMsPerBucket ?? 150_000_000;

  const timestamps = Array.from({ length: bucketCount }, (_, i) => new Date(startMs + i * 300_000));
  if (params.includeUnsettledBucketAtEnd) {
    timestamps.push(new Date(startMs + bucketCount * 300_000));
  }

  const reqValues = timestamps.map(() => requests);
  const durValues = timestamps.map(() => durationMs);

  const splitIndex = Math.max(1, Math.floor(timestamps.length / 2));

  const page1: GetMetricDataOutput = {
    NextToken: 'cw-page-2',
    MetricDataResults: [
      {
        Id: 'lambda_requests',
        Label: 'Invocations',
        StatusCode: 'PartialData',
        Timestamps: timestamps.slice(0, splitIndex),
        Values: reqValues.slice(0, splitIndex),
      },
      {
        Id: 'lambda_duration',
        Label: 'Duration',
        StatusCode: 'PartialData',
        Timestamps: timestamps.slice(0, splitIndex),
        Values: durValues.slice(0, splitIndex),
      },
    ],
  };

  const page2Timestamps = params.includeDuplicateInPage2
    ? [timestamps[0]!, ...timestamps.slice(splitIndex)]
    : timestamps.slice(splitIndex);
  const page2ReqValues = params.includeDuplicateInPage2
    ? [reqValues[0]!, ...reqValues.slice(splitIndex)]
    : reqValues.slice(splitIndex);
  const page2DurValues = params.includeDuplicateInPage2
    ? [durValues[0]!, ...durValues.slice(splitIndex)]
    : durValues.slice(splitIndex);

  const page2: GetMetricDataOutput = {
    MetricDataResults: [
      {
        Id: 'lambda_requests',
        Label: 'Invocations',
        StatusCode: 'Complete',
        Timestamps: page2Timestamps,
        Values: page2ReqValues,
      },
      {
        Id: 'lambda_duration',
        Label: 'Duration',
        StatusCode: 'Complete',
        Timestamps: page2Timestamps,
        Values: page2DurValues,
      },
    ],
  };

  return [page1, page2];
}
