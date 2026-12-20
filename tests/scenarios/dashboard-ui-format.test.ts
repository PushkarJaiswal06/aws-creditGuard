import { describe, expect, it } from 'vitest';
import {
  formatIncidentTitle,
  formatMultiplier,
  formatUsdAmount,
  maskActorId,
} from '../../services/dashboard/web/src/utils.js';

// Dashboard readability fixes from the Dec 20 hosted-console review: numbers a judge or a new
// operator can read at a glance, and no raw Cognito subject on screen.

describe('dashboard display formatting', () => {
  it('rounds the baseline multiplier to two decimals', () => {
    expect(formatMultiplier('205.189586628479')).toBe('205.19×');
    expect(formatMultiplier(1)).toBe('1.00×');
    expect(formatMultiplier(null)).toBe('—');
    expect(formatMultiplier('not-a-number')).toBe('—');
  });

  it('keeps sub-cent costs visible instead of showing $0.00', () => {
    expect(formatUsdAmount({ exactUsd: '0.000812', displayUsd: '0.00' })).toBe('0.0008');
    expect(formatUsdAmount({ exactUsd: '0.00004', displayUsd: '0.00' })).toBe('<0.0001');
    expect(formatUsdAmount({ exactUsd: '0', displayUsd: '0.00' })).toBe('0.00');
    expect(formatUsdAmount({ exactUsd: '12.3456', displayUsd: '12.35' })).toBe('12.35');
    expect(formatUsdAmount({ displayUsd: '3.10' })).toBe('3.10');
    expect(formatUsdAmount(null)).toBeNull();
  });

  it('masks operator identifiers but leaves policy references readable', () => {
    expect(maskActorId('a4785458-1111-2222-3333-444455559c1e')).toBe('operator ••••9c1e');
    expect(maskActorId('ops.lead@example.com')).toBe('op•••@example.com');
    expect(maskActorId('policy:standing-cap-1')).toBe('policy:standing-cap-1');
    expect(maskActorId(null)).toBe('operator');
    expect(maskActorId('a4785458-1111-2222-3333-444455559c1e')).not.toContain('a4785458');
  });

  it('titles incidents from the real resource, not a pilot label', () => {
    expect(formatIncidentTitle('lambda:orders-worker')).toBe('orders-worker: invocation spike');
    expect(formatIncidentTitle('lambda:orders-worker', '205.1895')).toBe('orders-worker: invocation spike, 205.19× baseline');
    expect(formatIncidentTitle(null)).toBe('No active cost incident');
  });
});
