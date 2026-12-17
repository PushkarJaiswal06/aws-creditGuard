import { z } from 'zod';

export const CloudWatchStatusCodeSchema = z.enum([
  'Complete',
  'InternalError',
  'PartialData',
  'Forbidden',
]);
export type CloudWatchStatusCode = z.infer<typeof CloudWatchStatusCodeSchema>;

export interface CloudWatchMetricDimension {
  readonly Name: string;
  readonly Value: string;
}

export interface CloudWatchMetric {
  readonly Namespace: string;
  readonly MetricName: string;
  readonly Dimensions?: readonly CloudWatchMetricDimension[];
}

export interface CloudWatchMetricStat {
  readonly Metric: CloudWatchMetric;
  readonly Period: number;
  readonly Stat: string;
}

export interface CloudWatchMetricDataQuery {
  readonly Id: string;
  readonly MetricStat?: CloudWatchMetricStat;
  readonly ReturnData?: boolean;
}

export interface GetMetricDataInput {
  readonly MetricDataQueries: readonly CloudWatchMetricDataQuery[];
  readonly StartTime: Date;
  readonly EndTime: Date;
  readonly NextToken?: string;
  readonly ScanBy?: 'TimestampDescending' | 'TimestampAscending';
  readonly MaxDatapoints?: number;
}

export interface CloudWatchMessage {
  readonly Code?: string;
  readonly Value?: string;
}

export interface CloudWatchMetricDataResult {
  readonly Id?: string;
  readonly Label?: string;
  readonly Timestamps?: readonly (Date | string)[];
  readonly Values?: readonly number[];
  readonly StatusCode?: CloudWatchStatusCode;
  readonly Messages?: readonly CloudWatchMessage[];
}

export interface GetMetricDataOutput {
  readonly MetricDataResults?: readonly CloudWatchMetricDataResult[];
  readonly NextToken?: string;
  readonly Messages?: readonly CloudWatchMessage[];
}

/**
 * Narrow read-only CloudWatch client boundary aligned with AWS SDK v3 GetMetricData.
 * Mutation and control-plane write methods are intentionally absent.
 */
export interface CloudWatchMetricsClient {
  getMetricData(input: GetMetricDataInput): Promise<GetMetricDataOutput>;
}

const CloudWatchMessageSchema = z.object({
  Code: z.string().optional(),
  Value: z.string().optional(),
});

const CloudWatchMetricDataResultSchema = z.object({
  Id: z.string().min(1).optional(),
  Label: z.string().optional(),
  Timestamps: z
    .array(z.union([z.date(), z.string().min(1)]))
    .optional(),
  Values: z.array(z.number()).optional(),
  StatusCode: CloudWatchStatusCodeSchema.optional(),
  Messages: z.array(CloudWatchMessageSchema).optional(),
});

export const GetMetricDataOutputSchema = z.object({
  MetricDataResults: z.array(CloudWatchMetricDataResultSchema).optional(),
  NextToken: z.string().min(1).optional(),
  Messages: z.array(CloudWatchMessageSchema).optional(),
});

export function createFixtureCloudWatchClient(
  handler: (input: GetMetricDataInput, callIndex: number) => GetMetricDataOutput | Promise<GetMetricDataOutput>,
): CloudWatchMetricsClient {
  let callIndex = 0;
  return {
    async getMetricData(input: GetMetricDataInput): Promise<GetMetricDataOutput> {
      const currentCall = callIndex;
      callIndex += 1;
      return handler(input, currentCall);
    },
  };
}

export function createPaginatedFixtureCloudWatchClient(
  pages: readonly GetMetricDataOutput[],
): CloudWatchMetricsClient {
  const byToken = new Map<string, GetMetricDataOutput>();
  for (let i = 1; i < pages.length; i += 1) {
    const prev = pages[i - 1];
    const curr = pages[i];
    if (prev?.NextToken && curr) {
      byToken.set(prev.NextToken, curr);
    }
  }

  return createFixtureCloudWatchClient(async (input) => {
    if (input.NextToken === undefined) {
      return pages[0] ?? { MetricDataResults: [] };
    }
    return byToken.get(input.NextToken) ?? { MetricDataResults: [] };
  });
}

/**
 * Adapts an AWS SDK v3 CloudWatchClient (or compatible sender) without coupling this package
 * directly to @aws-sdk/client-cloudwatch until live AWS collection is wired.
 */
export function adaptAwsSdkCloudWatchSender<TCommand>(
  sender: { send(command: TCommand): Promise<GetMetricDataOutput> },
  createGetMetricDataCommand: (input: GetMetricDataInput) => TCommand,
): CloudWatchMetricsClient {
  return {
    async getMetricData(input: GetMetricDataInput): Promise<GetMetricDataOutput> {
      return sender.send(createGetMetricDataCommand(input));
    },
  };
}
