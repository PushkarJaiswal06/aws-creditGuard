import { describe, expect, it } from 'vitest';
import {
  BEDROCK_PRICE_VERSION,
  assessBedrockSpend,
  normalizeModelId,
  routeScheduledInvestigatorEvent,
  runBedrockSweep,
  type BedrockMetricsReader,
  type BedrockSpendAlert,
  type BedrockSpendStore,
  type BedrockSpendView,
  type BedrockTokenSeries,
  type S02WorkerHandlers,
} from '@credit-guard/response';
import { synthCreditGuardS02ResponseTemplate } from '../../infra/src/index.js';
import { formatBedrockRate, formatTokens } from '../../services/dashboard/web/src/utils.js';

const NOW = '2026-12-20T15:07:30Z';
const NOVA = 'amazon.nova-micro-v1:0';
const base = { accountAlias: 'bedrock-pilot', region: 'us-east-1', nowUtc: NOW };

/** Five-minute buckets: 14:50, 14:55, 15:00 are settled; 15:05 is not (settle lag + incomplete). */
function fiveMin(modelId: string, kind: 'input' | 'output', perBucket: number, starts = ['14:50', '14:55', '15:00']): BedrockTokenSeries {
  return { modelId, kind, points: starts.map((t) => ({ startUtc: `2026-12-20T${t}:00Z`, tokens: perBucket })) };
}
/** 24 hourly buckets ending at 14:00 (the current partial hour and the previous hour are excluded from baseline). */
function hourly(modelId: string, kind: 'input' | 'output', perHour: number): BedrockTokenSeries {
  const points = Array.from({ length: 24 }, (_, i) => ({ startUtc: new Date(Date.parse('2026-12-19T14:00:00Z') + i * 3_600_000).toISOString().replace('.000', ''), tokens: perHour }));
  return { modelId, kind, points };
}

class FakeStore implements BedrockSpendStore {
  view: BedrockSpendView | null = null;
  readonly alerts = new Map<string, BedrockSpendAlert>();
  async putBedrockSpendView(view: BedrockSpendView) { this.view = view; }
  async getBedrockSpendView() { return this.view; }
  async putBedrockAlertIfAbsent(alert: BedrockSpendAlert) {
    if (this.alerts.has(alert.alertId)) return false;
    this.alerts.set(alert.alertId, alert);
    return true;
  }
  async listBedrockAlerts() { return [...this.alerts.values()]; }
}

describe('Bedrock token-spend detector (alert-only)', () => {
  it('flags a priced spike against the 24 h baseline and explains it without proposing an action', () => {
    const view = assessBedrockSpend({ ...base, fiveMinute: [fiveMin(NOVA, 'output', 12_000)], hourly: [hourly(NOVA, 'output', 1_000)] });
    const m = view.models[0]!;
    expect(view.priceVersion).toBe(BEDROCK_PRICE_VERSION);
    expect(view.windowStartUtc).toBe('2026-12-20T14:50:00Z');
    expect(view.windowEndUtc).toBe('2026-12-20T15:05:00Z');
    expect(m.label).toBe('Amazon Nova Micro');
    expect(m.windowOutputTokens).toBe(36_000);
    expect(m.currentUsdPerHour).toBeCloseTo(0.02016, 6);
    expect(m.baselineUsdPerHour).toBeCloseTo(0.00014, 6);
    expect(m.multiplier).toBeGreaterThan(100);
    expect(m.status).toBe('spike');
  });

  it('stays normal for ordinary traffic and below the token floor', () => {
    const view = assessBedrockSpend({ ...base, fiveMinute: [fiveMin(NOVA, 'output', 100)], hourly: [hourly(NOVA, 'output', 1_000)] });
    expect(view.models[0]!.status).toBe('normal');
    expect(view.models[0]!.multiplier).toBeCloseTo(1.2, 2);
  });

  it('does not alert when a new model is cheap: below the $0.01/hr floor', () => {
    const view = assessBedrockSpend({ ...base, fiveMinute: [fiveMin(NOVA, 'input', 5_000)], hourly: [] });
    const m = view.models[0]!;
    expect(m.windowInputTokens).toBe(15_000);
    expect(m.currentUsdPerHour!).toBeLessThan(0.01);
    expect(m.multiplier).toBeNull();
    expect(m.status).toBe('normal');
  });

  it('flags an unpriced model on token rate alone and never invents a price', () => {
    const view = assessBedrockSpend({ ...base, fiveMinute: [fiveMin('acme.custom-model-v1', 'input', 20_000)], hourly: [] });
    const m = view.models[0]!;
    expect(m.priced).toBe(false);
    expect(m.currentUsdPerHour).toBeNull();
    expect(m.last24hUsd).toBeNull();
    expect(m.currentTokensPerHour).toBe(240_000);
    expect(m.status).toBe('spike');
  });

  it('ignores the unsettled bucket so a partial minute cannot trigger an alert', () => {
    const view = assessBedrockSpend({ ...base, fiveMinute: [fiveMin(NOVA, 'output', 5_000_000, ['15:05'])], hourly: [] });
    expect(view.models[0]!.windowOutputTokens).toBe(0);
    expect(view.models[0]!.status).toBe('idle');
  });

  it('prices cross-region inference profiles as their base model', () => {
    expect(normalizeModelId('us.amazon.nova-micro-v1:0')).toBe(NOVA);
    expect(normalizeModelId('global.anthropic.claude-3-5-haiku-20241022-v1:0')).toBe('anthropic.claude-3-5-haiku-20241022-v1:0');
    const view = assessBedrockSpend({ ...base, fiveMinute: [fiveMin('us.' + NOVA, 'output', 12_000)], hourly: [] });
    expect(view.models[0]!.priced).toBe(true);
    expect(view.models[0]!.label).toBe('Amazon Nova Micro');
  });

  it('stores the view and raises at most one alert per model per hour', async () => {
    const reader: BedrockMetricsReader = {
      async read({ periodSeconds }) {
        return periodSeconds === 300 ? [fiveMin(NOVA, 'output', 12_000)] : [hourly(NOVA, 'output', 1_000)];
      },
    };
    const store = new FakeStore();
    const sent: BedrockSpendAlert[] = [];
    const notify = async (a: BedrockSpendAlert) => { sent.push(a); };
    const first = await runBedrockSweep({ ...base, reader, store, notify });
    const second = await runBedrockSweep({ ...base, nowUtc: '2026-12-20T15:12:30Z', reader, store, notify });
    expect(first.alerts).toHaveLength(1);
    expect(second.alerts).toHaveLength(0);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.action).toBe('alert-only');
    expect(sent[0]!.alertId).toBe(`2026-12-20T15:00:00Z#${NOVA}`);
    expect(sent[0]!.explanation).toContain('Alert only');
    expect(store.view?.models[0]!.status).toBe('spike');
  });

  it('isolates a failing Bedrock sweep from the Lambda and EC2 sweeps', async () => {
    const calls: string[] = [];
    const handlers = {
      scheduledInvestigatorHandler: async () => { calls.push('lambda'); return { status: 'insufficient-evidence' }; },
      ec2SweepHandler: async () => { calls.push('ec2'); return { ec2: [] }; },
      bedrockSweepHandler: async () => { calls.push('bedrock'); throw new Error('AccessDenied cloudwatch:ListMetrics'); },
    } as unknown as S02WorkerHandlers;
    const result = (await routeScheduledInvestigatorEvent(handlers, { source: 'aws.events', 'detail-type': 'Scheduled Event' })) as Record<string, unknown>;
    expect(calls).toEqual(['lambda', 'ec2', 'bedrock']);
    expect(result['status']).toBe('insufficient-evidence');
    expect(String(result['bedrockSkipped'])).toContain('bedrock-sweep-error');
    calls.length = 0;
    await routeScheduledInvestigatorEvent(handlers, { resourceId: 'lambda:x', functionName: 'x' });
    expect(calls).toEqual(['lambda']);
  });

  it('gives the investigator only ListMetrics and BEDROCK# memory, with no Bedrock or write grants', () => {
    type Statement = { Sid?: string; Effect?: string; Action?: string | string[]; Condition?: Record<string, Record<string, unknown>> };
    const template = synthCreditGuardS02ResponseTemplate({ accountAlias: 'bedrock-pilot', expectedAwsAccountId: '111122223333', region: 'us-east-1' });
    const resources = (template['Resources'] ?? {}) as Record<string, { Type?: string; Properties?: Record<string, unknown> }>;
    const all: Statement[] = Object.values(resources)
      .filter((r) => r.Type === 'AWS::IAM::Policy')
      .flatMap((r) => ((r.Properties?.['PolicyDocument'] as { Statement?: Statement[] } | undefined)?.Statement ?? []));
    const metrics = all.find((s) => s.Sid === 'InvestigatorBedrockSpendMetrics');
    expect(metrics?.Action).toBe('cloudwatch:ListMetrics');
    const memory = all.find((s) => s.Sid === 'InvestigatorBedrockSpendMemory');
    expect(memory?.Condition?.['ForAllValues:StringLike']?.['dynamodb:LeadingKeys']).toEqual(['BEDROCK#*']);
    const acts = (s: Statement) => (Array.isArray(s.Action) ? s.Action : [s.Action ?? '']);
    expect(acts(memory!).sort()).toEqual(['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:Query']);
    // Nothing anywhere grants a Bedrock control-plane write (alert-only).
    expect(all.some((s) => s.Effect !== 'Deny' && acts(s).some((a) => /^bedrock:(Put|Delete|Create|Update)/.test(a)))).toBe(false);
  });

  it('formats token counts and sub-cent hourly rates for the panel', () => {
    expect(formatTokens(950)).toBe('950');
    expect(formatTokens(12_400)).toBe('12k');
    expect(formatTokens(4_200)).toBe('4.2k');
    expect(formatTokens(1_250_000)).toBe('1.3M');
    expect(formatBedrockRate(0.02016)).toBe('$0.02/hr');
    expect(formatBedrockRate(0.00014)).toBe('$0.0001/hr');
    expect(formatBedrockRate(null)).toBe('unpriced');
  });
});
