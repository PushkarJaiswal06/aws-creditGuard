import { describe, expect, it } from 'vitest';
import type { CloudWatchMetricsClient } from '@credit-guard/collectors';
import { collectLiveQueueSnapshot, type SqsQueueHealthClient } from '@credit-guard/response';

const NOW = '2026-12-19T20:05:00.000Z';
const WINDOW = { startUtc: '2026-12-19T19:40:00.000Z', endUtc: '2026-12-19T19:50:00.000Z' };

function sqs(visible: number | null, inFlight: number | null): SqsQueueHealthClient {
  return {
    async getQueueAttributes(input) {
      return {
        approximateNumberOfMessages: visible,
        approximateAgeOfOldestMessageSeconds: null,
        approximateNumberOfMessagesNotVisible: inFlight,
        observedAtUtc: input.observedAtUtc,
      };
    },
  };
}

function metrics(byId: Record<string, number[] | null>): CloudWatchMetricsClient & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async getMetricData(input) {
      const query = input.MetricDataQueries[0]!;
      calls.push(query.Id);
      const values = byId[query.Id];
      return {
        MetricDataResults: [
          { Id: query.Id, StatusCode: 'Complete', Values: values ?? [], Timestamps: [] },
        ],
      } as never;
    },
  } as CloudWatchMetricsClient & { calls: string[] };
}

const base = {
  queueUrl: 'https://sqs.us-east-1.amazonaws.com/000000000000/pilot-queue',
  queueName: 'pilot-queue',
  arrivalWindow: WINDOW,
  nowUtc: NOW,
  maxAgeSeconds: 300,
};

describe('live SQS queue snapshot for the scheduled investigator', () => {
  it('reports an empty queue as age 0 without querying the age metric', async () => {
    const cw = metrics({ sqs_sent: [60] });
    const result = await collectLiveQueueSnapshot({ ...base, sqsClient: sqs(0, 0), metricsClient: cw });
    expect(result.snapshot).toMatchObject({
      queueName: 'pilot-queue',
      queuedItems: 0,
      oldestItemAgeSeconds: 0,
      arrivalRatePerMinute: 6,
      observedAtUtc: NOW,
      maxAgeSeconds: 300,
    });
    expect(cw.calls).toEqual(['sqs_sent']);
  });

  it('uses the CloudWatch oldest-message age for a non-empty queue', async () => {
    const cw = metrics({ sqs_oldest_age: [42.4, 10], sqs_sent: [30] });
    const result = await collectLiveQueueSnapshot({ ...base, sqsClient: sqs(5, 2), metricsClient: cw });
    expect(result.snapshot?.queuedItems).toBe(7);
    expect(result.snapshot?.oldestItemAgeSeconds).toBe(42);
  });

  it('keeps missing age evidence missing instead of inventing zero', async () => {
    const cw = metrics({ sqs_oldest_age: [], sqs_sent: [30] });
    const result = await collectLiveQueueSnapshot({ ...base, sqsClient: sqs(5, 0), metricsClient: cw });
    expect(result.snapshot).toBeNull();
    expect(result.warnings.join(' ')).toMatch(/ApproximateAgeOfOldestMessage missing/);
  });

  it('returns no snapshot when queue depth or arrivals are unavailable', async () => {
    const depthMissing = await collectLiveQueueSnapshot({
      ...base,
      sqsClient: sqs(null, null),
      metricsClient: metrics({ sqs_sent: [1] }),
    });
    expect(depthMissing.snapshot).toBeNull();
    const arrivalsMissing = await collectLiveQueueSnapshot({
      ...base,
      sqsClient: sqs(0, 0),
      metricsClient: metrics({ sqs_sent: null }),
    });
    expect(arrivalsMissing.snapshot).toBeNull();
  });
});
