import { describe, expect, it } from 'vitest';
import { parseFunding, type Funding } from '@credit-guard/contracts';
import { refreshFreePlanFunding } from '@credit-guard/response';

const stored: Funding = parseFunding({
  schemaVersion: '1.0.0',
  fundingId: 'pilot-free-tier-live',
  accountAlias: 'pilot',
  accountMode: 'free',
  currency: 'USD',
  source: 'aws-freetier-api',
  isManualInput: false,
  availableCreditsUsd: '160',
  creditsObservedAtUtc: '2026-12-20T00:00:00.000Z',
  maxSnapshotAgeSeconds: 3600,
  billingWatermarkUtc: null,
  watermarkOverlapKnown: false,
  planExpiresAtUtc: '2027-06-01T00:00:00.000Z',
  eligibleServices: ['aws-lambda'],
  eventReserve: null,
});
const now = '2026-12-20T08:30:00.000Z';

describe('live Free-plan credit refresh for scheduled sweeps', () => {
  it('replaces only the observed balance, time and expiry', () => {
    const fresh = refreshFreePlanFunding(
      stored,
      { planType: 'FREE', remainingCreditsUsd: '159.42', expiresAtUtc: '2027-06-01T00:00:00Z' },
      now,
    );
    expect(fresh.accountMode).toBe('free');
    if (fresh.accountMode !== 'free') throw new Error('unreachable');
    expect(fresh.availableCreditsUsd).toBe('159.42');
    expect(fresh.creditsObservedAtUtc).toBe(now);
    expect(fresh.maxSnapshotAgeSeconds).toBe(3600);
    expect(fresh.eligibleServices).toEqual(['aws-lambda']);
    expect(fresh.source).toBe('aws-freetier-api');
  });

  it('keeps the stored snapshot (still stale, fail closed) on a failed or non-Free read', () => {
    expect(refreshFreePlanFunding(stored, null, now)).toBe(stored);
    expect(
      refreshFreePlanFunding(stored, { planType: 'PAID', remainingCreditsUsd: null, expiresAtUtc: null }, now),
    ).toBe(stored);
    expect(
      refreshFreePlanFunding(stored, { planType: 'FREE', remainingCreditsUsd: '1e-7', expiresAtUtc: '2027-06-01T00:00:00Z' }, now),
    ).toBe(stored);
    expect(
      refreshFreePlanFunding(stored, { planType: 'FREE', remainingCreditsUsd: '10', expiresAtUtc: 'not-a-date' }, now),
    ).toBe(stored);
  });
});
