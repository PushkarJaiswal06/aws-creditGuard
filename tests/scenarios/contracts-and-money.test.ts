import { describe, expect, it } from 'vitest';
import {
  ContractValidationError,
  SCHEMA_VERSION_V1,
  parseLambdaObservation,
  parseLambdaObservations,
} from '@credit-guard/contracts';
import {
  PRICE_CATALOG_V1,
  addRational,
  deduplicateObservations,
  priceLambdaObservations,
  rationalFromDecimal,
  toMoney,
} from '@credit-guard/estimator';

function validRequestObservation(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: SCHEMA_VERSION_V1,
    observationKind: 'usage',
    observationId: 'obs-req-1',
    sourceEventId: 'cw-req-1',
    source: 'synthetic-replay',
    accountAlias: 'winter-fest-demo',
    region: 'us-east-1',
    service: 'aws-lambda',
    resourceId: 'lambda:rehearsal-clip-processor',
    interval: {
      startUtc: '2026-12-18T22:00:00Z',
      endUtc: '2026-12-18T22:05:00Z',
    },
    receivedAtUtc: '2026-12-18T22:05:30Z',
    meter: 'lambda-requests',
    unit: 'requests',
    quantity: 50_000,
    dimensions: {
      architecture: 'x86_64',
      triggerType: 'sqs',
    },
    evidenceRefs: ['cw:Invocations:1'],
    isSynthetic: true,
    ...overrides,
  };
}

describe('Single validation boundary and money arithmetic', () => {
  it('rejects unsupported major schemaVersion, malformed timestamps, mismatched units, and raw 12-digit account IDs', () => {
    // Unsupported major version
    try {
      parseLambdaObservation(validRequestObservation({ schemaVersion: '2.0.0' }));
      expect.unreachable('Expected ContractValidationError for major v2');
    } catch (err) {
      expect(err).toBeInstanceOf(ContractValidationError);
      expect((err as ContractValidationError).code).toBe('UNSUPPORTED_MAJOR_VERSION');
    }

    // Non-UTC timestamp and impossible calendar date
    expect(() =>
      parseLambdaObservation(
        validRequestObservation({
          receivedAtUtc: '2026-12-18T22:05:30+05:30',
        }),
      ),
    ).toThrow(ContractValidationError);

    expect(() =>
      parseLambdaObservation(
        validRequestObservation({
          interval: {
            startUtc: '2026-02-30T00:00:00Z',
            endUtc: '2026-03-01T00:00:00Z',
          },
        }),
      ),
    ).toThrow(ContractValidationError);

    // Inverted half-open interval
    expect(() =>
      parseLambdaObservation(
        validRequestObservation({
          interval: {
            startUtc: '2026-12-18T22:05:00Z',
            endUtc: '2026-12-18T22:05:00Z',
          },
        }),
      ),
    ).toThrow(ContractValidationError);

    // Mismatched meter and unit
    expect(() =>
      parseLambdaObservation(validRequestObservation({ unit: 'ms' })),
    ).toThrow(ContractValidationError);

    // Duration in ms without allocatedMemoryMb
    expect(() =>
      parseLambdaObservation(
        validRequestObservation({
          meter: 'lambda-duration',
          unit: 'ms',
          quantity: 1000,
          dimensions: { architecture: 'x86_64' },
        }),
      ),
    ).toThrow(ContractValidationError);

    // Raw 12-digit AWS account ID rejected
    expect(() =>
      parseLambdaObservation(validRequestObservation({ accountAlias: '123456789012' })),
    ).toThrow(ContractValidationError);

    // Non-integer requests rejected
    expect(() =>
      parseLambdaObservation(validRequestObservation({ quantity: 10.5 })),
    ).toThrow(ContractValidationError);
  });

  it('deduplicates exact retried observations and rejects conflicting payloads under the same observationId', () => {
    const first = validRequestObservation();
    const retried = validRequestObservation({
      receivedAtUtc: '2026-12-18T22:06:15Z',
    });

    const dedup = deduplicateObservations([first, retried]);
    expect(dedup.accepted).toHaveLength(1);
    expect(dedup.duplicateCount).toBe(1);
    expect(dedup.duplicateObservationIds).toEqual(['obs-req-1']);

    const conflicting = validRequestObservation({ quantity: 99_999 });
    expect(() => deduplicateObservations([first, conflicting])).toThrow(ContractValidationError);
  });

  it('avoids binary floating-point drift and rounds HALF_UP deterministically at display boundaries', () => {
    const sum = addRational(rationalFromDecimal('0.1'), rationalFromDecimal('0.2'));
    expect(toMoney(sum).exactUsd).toBe('0.30');
    expect(toMoney(sum).displayUsd).toBe('0.30');

    expect(toMoney(rationalFromDecimal('0.004999')).displayUsd).toBe('0.00');
    expect(toMoney(rationalFromDecimal('0.005')).displayUsd).toBe('0.01');
    expect(toMoney(rationalFromDecimal('0.015')).displayUsd).toBe('0.02');
    expect(toMoney(rationalFromDecimal('-0.005')).displayUsd).toBe('-0.01');

    // Sum 1,000 separate observations of 1,000 ms at 128 MB (125 GB-seconds total at arm64)
    // 125 * $0.0000133334 = $0.001666675
    const microBatch = Array.from({ length: 1000 }, (_, i) =>
      validRequestObservation({
        observationId: `obs-dur-${i}`,
        sourceEventId: `cw-dur-${i}`,
        meter: 'lambda-duration',
        unit: 'ms',
        quantity: 1000,
        dimensions: {
          architecture: 'arm64',
          allocatedMemoryMb: 128,
        },
      }),
    );

    const priced = priceLambdaObservations({
      observations: parseLambdaObservations(microBatch),
      catalog: PRICE_CATALOG_V1,
      referenceUtc: '2026-12-18T22:06:00Z',
    });

    expect(priced.coverageStatus).toBe('complete');
    expect(priced.durationCostUsd.exactUsd).toBe('0.001666675');
    expect(priced.durationCostUsd.displayUsd).toBe('0.00');
    expect(priced.durationCostUsd.roundingMode).toBe('HALF_UP');
  });

  it('prices Lambda x86_64 requests and duration accurately and flags missing regional price coverage', () => {
    const observations = [
      validRequestObservation({ quantity: 50_000 }),
      validRequestObservation({
        observationId: 'obs-dur-1',
        sourceEventId: 'cw-dur-1',
        meter: 'lambda-duration',
        unit: 'ms',
        quantity: 150_000_000,
        dimensions: { architecture: 'x86_64', allocatedMemoryMb: 1024 },
      }),
    ];

    const priced = priceLambdaObservations({
      observations,
      catalog: PRICE_CATALOG_V1,
      referenceUtc: '2026-12-18T22:06:00Z',
    });

    // 50,000 req * $0.20/1M = $0.01; 150,000 GB-sec * $0.0000166667 = $2.500005
    expect(priced.requestCostUsd.exactUsd).toBe('0.01');
    expect(priced.durationCostUsd.exactUsd).toBe('2.500005');
    expect(priced.totalCostUsd.exactUsd).toBe('2.510005');
    expect(priced.totalCostUsd.displayUsd).toBe('2.51');
    expect(priced.coverageStatus).toBe('complete');

    // Unsupported region -> marked unpriced and incomplete coverage
    const unpricedRegionObs = [validRequestObservation({ region: 'eu-central-9' })];
    const unpricedResult = priceLambdaObservations({
      observations: unpricedRegionObs,
      catalog: PRICE_CATALOG_V1,
      referenceUtc: '2026-12-18T22:06:00Z',
    });
    expect(unpricedResult.coverageStatus).toBe('unknown');
    expect(unpricedResult.unpricedObservationIds).toEqual(['obs-req-1']);
    expect(unpricedResult.missingPrices).toEqual(['eu-central-9:aws-lambda:lambda-requests:x86_64']);
  });

  it('rejects overlapping windows of different resolutions while preserving same-resolution retries', () => {
    const fiveMinReq = validRequestObservation({
      observationId: 'obs-5m-req',
      sourceEventId: 'cw-5m-req',
      interval: {
        startUtc: '2026-12-18T22:00:00Z',
        endUtc: '2026-12-18T22:05:00Z',
      },
      quantity: 50_000,
    });
    const fiveMinDur = validRequestObservation({
      observationId: 'obs-5m-dur',
      sourceEventId: 'cw-5m-dur',
      meter: 'lambda-duration',
      unit: 'ms',
      interval: {
        startUtc: '2026-12-18T22:00:00Z',
        endUtc: '2026-12-18T22:05:00Z',
      },
      quantity: 150_000_000,
      dimensions: { architecture: 'x86_64', allocatedMemoryMb: 1024 },
    });

    // Same-resolution retry preserves USD 2.510005 without double counting
    const retriedFiveMin = priceLambdaObservations({
      observations: [
        fiveMinReq,
        fiveMinDur,
        { ...fiveMinReq, receivedAtUtc: '2026-12-18T22:06:00Z' },
        { ...fiveMinDur, receivedAtUtc: '2026-12-18T22:06:00Z' },
      ],
      catalog: PRICE_CATALOG_V1,
      referenceUtc: '2026-12-18T22:06:30Z',
    });
    expect(retriedFiveMin.deduplication.duplicateCount).toBe(2);
    expect(retriedFiveMin.totalCostUsd.exactUsd).toBe('2.510005');

    // Overlapping 1-minute diagnostic buckets alongside 5-minute buckets must be rejected
    const oneMinReqs = Array.from({ length: 5 }, (_, idx) =>
      validRequestObservation({
        observationId: `obs-1m-req-${idx}`,
        sourceEventId: `cw-1m-req-${idx}`,
        interval: {
          startUtc: `2026-12-18T22:0${idx}:00Z`,
          endUtc: `2026-12-18T22:0${idx + 1}:00Z`,
        },
        quantity: 10_000,
      }),
    );
    const oneMinDurs = Array.from({ length: 5 }, (_, idx) =>
      validRequestObservation({
        observationId: `obs-1m-dur-${idx}`,
        sourceEventId: `cw-1m-dur-${idx}`,
        meter: 'lambda-duration',
        unit: 'ms',
        interval: {
          startUtc: `2026-12-18T22:0${idx}:00Z`,
          endUtc: `2026-12-18T22:0${idx + 1}:00Z`,
        },
        quantity: 30_000_000,
        dimensions: { architecture: 'x86_64', allocatedMemoryMb: 1024 },
      }),
    );

    expect(() =>
      priceLambdaObservations({
        observations: [fiveMinReq, fiveMinDur, ...oneMinReqs, ...oneMinDurs],
        catalog: PRICE_CATALOG_V1,
        referenceUtc: '2026-12-18T22:06:30Z',
      }),
    ).toThrow(ContractValidationError);

    // Shifted overlapping 5-minute windows are also rejected
    const shiftedFiveMinReq = validRequestObservation({
      observationId: 'obs-5m-shifted',
      sourceEventId: 'cw-5m-shifted',
      interval: {
        startUtc: '2026-12-18T22:02:00Z',
        endUtc: '2026-12-18T22:07:00Z',
      },
      receivedAtUtc: '2026-12-18T22:07:30Z',
      quantity: 50_000,
    });
    expect(() => deduplicateObservations([fiveMinReq, shiftedFiveMinReq])).toThrow(
      ContractValidationError,
    );
  });

  it('prefers completed samples over partial samples regardless of input order while keeping partial-only incomplete and completed conflicts visible', () => {
    const partialReq = validRequestObservation({
      observationId: 'obs-req-1',
      sourceEventId: 'cw-req-1',
      quantity: 50_000,
      completeness: 'partial',
    });
    const completeReq = validRequestObservation({
      observationId: 'obs-req-1',
      sourceEventId: 'cw-req-1',
      quantity: 50_000,
    });
    const completeDur = validRequestObservation({
      observationId: 'obs-dur-1',
      sourceEventId: 'cw-dur-1',
      meter: 'lambda-duration',
      unit: 'ms',
      quantity: 150_000_000,
      dimensions: { architecture: 'x86_64', allocatedMemoryMb: 1024 },
    });

    const partialFirst = priceLambdaObservations({
      observations: [partialReq, completeDur, completeReq],
      catalog: PRICE_CATALOG_V1,
      referenceUtc: '2026-12-18T22:06:00Z',
    });
    const completeFirst = priceLambdaObservations({
      observations: [completeReq, completeDur, partialReq],
      catalog: PRICE_CATALOG_V1,
      referenceUtc: '2026-12-18T22:06:00Z',
    });

    expect(partialFirst.totalCostUsd.exactUsd).toBe('2.510005');
    expect(completeFirst.totalCostUsd.exactUsd).toBe('2.510005');
    expect(partialFirst.meterCoverage.status).toBe('complete');
    expect(completeFirst.meterCoverage.status).toBe('complete');
    expect(partialFirst.meterCoverage.incompleteObservationIds).toEqual([]);
    expect(completeFirst.meterCoverage.incompleteObservationIds).toEqual([]);
    expect(partialFirst.deduplication.supersededPartialObservationIds).toEqual(['obs-req-1']);
    expect(completeFirst.deduplication.supersededPartialObservationIds).toEqual(['obs-req-1']);

    // Different observationId on partial vs complete for the same scoped bucket still reconciles order-independently
    const distinctIdPartialReq = validRequestObservation({
      observationId: 'obs-req-partial-v0',
      sourceEventId: 'cw-req-partial-v0',
      quantity: 12_345,
      completeness: 'partial',
    });
    const distinctPartialFirst = priceLambdaObservations({
      observations: [distinctIdPartialReq, completeDur, completeReq],
      catalog: PRICE_CATALOG_V1,
      referenceUtc: '2026-12-18T22:06:00Z',
    });
    const distinctCompleteFirst = priceLambdaObservations({
      observations: [completeReq, completeDur, distinctIdPartialReq],
      catalog: PRICE_CATALOG_V1,
      referenceUtc: '2026-12-18T22:06:00Z',
    });
    expect(distinctPartialFirst.totalCostUsd.exactUsd).toBe('2.510005');
    expect(distinctCompleteFirst.totalCostUsd.exactUsd).toBe('2.510005');
    expect(distinctPartialFirst.meterCoverage.status).toBe('complete');
    expect(distinctCompleteFirst.meterCoverage.status).toBe('complete');

    // Partial-only bucket never becomes complete
    const partialOnly = priceLambdaObservations({
      observations: [partialReq, completeDur],
      catalog: PRICE_CATALOG_V1,
      referenceUtc: '2026-12-18T22:06:00Z',
    });
    expect(partialOnly.meterCoverage.status).toBe('partial');
    expect(partialOnly.meterCoverage.incompleteObservationIds).toEqual(['obs-req-1']);
    expect(partialOnly.requestCostUsd.exactUsd).toBe('0.00');

    // Conflicts between two completed samples remain visible and throw
    const conflictingComplete = validRequestObservation({
      observationId: 'obs-req-1',
      sourceEventId: 'cw-req-1',
      quantity: 99_999,
    });
    expect(() => deduplicateObservations([completeReq, conflictingComplete])).toThrow(
      ContractValidationError,
    );
  });

  it('deduplicates identical CloudWatch sweep buckets with distinct observation and source-event IDs while failing on conflicting values', () => {
    const cwReq1 = validRequestObservation({
      observationId: 'obs-cw-snapshot-a-req',
      sourceEventId: 'cw-snapshot-a-req',
      source: 'cloudwatch-sweep',
      quantity: 50_000,
    });
    const cwDur1 = validRequestObservation({
      observationId: 'obs-cw-snapshot-a-dur',
      sourceEventId: 'cw-snapshot-a-dur',
      source: 'cloudwatch-sweep',
      meter: 'lambda-duration',
      unit: 'ms',
      quantity: 150_000_000,
      dimensions: { architecture: 'x86_64', allocatedMemoryMb: 1024 },
    });

    const cwReq2 = validRequestObservation({
      observationId: 'obs-cw-snapshot-b-req',
      sourceEventId: 'cw-snapshot-b-req',
      source: 'cloudwatch-sweep',
      receivedAtUtc: '2026-12-18T22:06:10Z',
      evidenceRefs: ['cw:Invocations:retry-b'],
      quantity: 50_000,
    });
    const cwDur2 = validRequestObservation({
      observationId: 'obs-cw-snapshot-b-dur',
      sourceEventId: 'cw-snapshot-b-dur',
      source: 'cloudwatch-sweep',
      receivedAtUtc: '2026-12-18T22:06:10Z',
      evidenceRefs: ['cw:Duration:retry-b'],
      meter: 'lambda-duration',
      unit: 'ms',
      quantity: 150_000_000,
      dimensions: { architecture: 'x86_64', allocatedMemoryMb: 1024 },
    });

    const priced = priceLambdaObservations({
      observations: [cwReq1, cwDur1, cwReq2, cwDur2],
      catalog: PRICE_CATALOG_V1,
      referenceUtc: '2026-12-18T22:06:30Z',
    });

    expect(priced.deduplication.accepted).toHaveLength(2);
    expect(priced.deduplication.duplicateCount).toBe(2);
    expect(priced.deduplication.duplicateObservationIds).toEqual([
      'obs-cw-snapshot-b-req',
      'obs-cw-snapshot-b-dur',
    ]);
    expect(priced.totalCostUsd.exactUsd).toBe('2.510005');

    // Differing values across distinct CloudWatch snapshot IDs for the same scoped bucket must still fail
    const conflictingCwReq2 = {
      ...cwReq2,
      quantity: 55_000,
    };
    expect(() =>
      priceLambdaObservations({
        observations: [cwReq1, cwDur1, conflictingCwReq2, cwDur2],
        catalog: PRICE_CATALOG_V1,
        referenceUtc: '2026-12-18T22:06:30Z',
      }),
    ).toThrow(ContractValidationError);
  });
});
