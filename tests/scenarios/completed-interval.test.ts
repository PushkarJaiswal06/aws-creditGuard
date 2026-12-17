import { expect, test } from 'vitest';
import { safeParseLambdaObservation } from '@credit-guard/contracts';

test('a completed usage bucket can only arrive at or after its end', () => {
  const observation = {
    schemaVersion: '1.0.0',
    observationKind: 'usage',
    observationId: 'sample-1',
    sourceEventId: 'sweep-1',
    source: 'synthetic-replay',
    accountAlias: 'demo',
    region: 'ap-south-1',
    service: 'aws-lambda',
    resourceId: 'rehearsal',
    interval: { startUtc: '2026-12-17T11:00:00Z', endUtc: '2026-12-17T11:05:00Z' },
    receivedAtUtc: '2026-12-17T11:05:00Z',
    meter: 'lambda-requests',
    unit: 'requests',
    quantity: 10_000,
    dimensions: { architecture: 'arm64' },
    evidenceRefs: ['metrics-1'],
    isSynthetic: true,
  };
  expect(safeParseLambdaObservation(observation).ok).toBe(true);
  const early = { ...observation, receivedAtUtc: '2026-12-17T11:04:59.999Z' };
  expect(safeParseLambdaObservation(early).ok).toBe(false);
});
