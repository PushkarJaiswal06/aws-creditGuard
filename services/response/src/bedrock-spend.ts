import { CloudWatchClient, GetMetricDataCommand, type MetricDataResult } from '@aws-sdk/client-cloudwatch';
import { z } from 'zod';

/**
 * Bedrock token-spend detection (alert-only). Reads the per-model token counts that
 * Amazon Bedrock publishes to CloudWatch, prices them with a versioned on-demand list
 * price table (MODELED), compares the latest settled 15 minutes with the previous 24 h
 * and raises at most one alert per model per hour. It never proposes or performs a
 * change: there is no write path to any customer resource.
 */
export const BEDROCK_PRICE_VERSION = 'bedrock-on-demand-us-east-1-v2026-12';

/** USD per 1M tokens, on-demand list price in us-east-1 (MODELED; excludes Free Tier and credits). */
export const BEDROCK_PRICES: Readonly<Record<string, { readonly label: string; readonly input: number; readonly output: number }>> = {
  'amazon.nova-micro-v1:0': { label: 'Amazon Nova Micro', input: 0.035, output: 0.14 },
  'amazon.nova-lite-v1:0': { label: 'Amazon Nova Lite', input: 0.06, output: 0.24 },
  'amazon.nova-pro-v1:0': { label: 'Amazon Nova Pro', input: 0.8, output: 3.2 },
  'anthropic.claude-3-haiku-20240307-v1:0': { label: 'Claude 3 Haiku', input: 0.25, output: 1.25 },
  'anthropic.claude-3-5-haiku-20241022-v1:0': { label: 'Claude 3.5 Haiku', input: 0.8, output: 4 },
  'anthropic.claude-3-5-sonnet-20240620-v1:0': { label: 'Claude 3.5 Sonnet', input: 3, output: 15 },
  'anthropic.claude-3-5-sonnet-20241022-v2:0': { label: 'Claude 3.5 Sonnet v2', input: 3, output: 15 },
  'anthropic.claude-3-7-sonnet-20250219-v1:0': { label: 'Claude 3.7 Sonnet', input: 3, output: 15 },
};

export const BEDROCK_RULE = {
  windowMinutes: 15,
  bucketSeconds: 300,
  baselineHours: 24,
  minMultiplier: 5,
  minUsdPerHour: 0.01,
  minWindowTokens: 10_000,
  /** Unpriced models: flag on token rate alone. */
  minUnpricedTokensPerHour: 200_000,
  settleLagSeconds: 60,
} as const;

const Iso = z.string().datetime({ offset: false });
const ModelId = z.string().min(1).max(200).regex(/^[A-Za-z0-9._:\-/]+$/);

export const BedrockModelSpendSchema = z.object({
  modelId: ModelId,
  label: z.string().max(120),
  priced: z.boolean(),
  windowInputTokens: z.number().nonnegative(),
  windowOutputTokens: z.number().nonnegative(),
  currentUsdPerHour: z.number().nonnegative().nullable(),
  baselineUsdPerHour: z.number().nonnegative().nullable(),
  currentTokensPerHour: z.number().nonnegative(),
  baselineTokensPerHour: z.number().nonnegative(),
  multiplier: z.number().nonnegative().nullable(),
  last24hUsd: z.number().nonnegative().nullable(),
  status: z.enum(['spike', 'elevated', 'normal', 'idle']),
}).strict();
export type BedrockModelSpend = z.infer<typeof BedrockModelSpendSchema>;

export const BedrockSpendViewSchema = z.object({
  schemaVersion: z.literal('1.0.0'),
  accountAlias: z.string().min(1).max(64),
  region: z.string().min(1).max(32),
  observedAtUtc: Iso,
  windowStartUtc: Iso,
  windowEndUtc: Iso,
  baselineStartUtc: Iso,
  baselineEndUtc: Iso,
  priceVersion: z.string().max(80),
  provenance: z.literal('aws-cloudwatch-bedrock'),
  models: z.array(BedrockModelSpendSchema).max(50),
}).strict();
export type BedrockSpendView = z.infer<typeof BedrockSpendViewSchema>;

export const BedrockSpendAlertSchema = z.object({
  schemaVersion: z.literal('1.0.0'),
  alertId: z.string().min(1).max(260),
  accountAlias: z.string().min(1).max(64),
  region: z.string().min(1).max(32),
  modelId: ModelId,
  label: z.string().max(120),
  raisedAtUtc: Iso,
  windowStartUtc: Iso,
  windowEndUtc: Iso,
  currentUsdPerHour: z.number().nonnegative().nullable(),
  baselineUsdPerHour: z.number().nonnegative().nullable(),
  multiplier: z.number().nonnegative().nullable(),
  windowTokens: z.number().nonnegative(),
  priceVersion: z.string().max(80),
  action: z.literal('alert-only'),
  explanation: z.string().max(600),
}).strict();
export type BedrockSpendAlert = z.infer<typeof BedrockSpendAlertSchema>;

export interface BedrockSpendStore {
  putBedrockSpendView(view: BedrockSpendView): Promise<void>;
  getBedrockSpendView(accountAlias: string, region: string): Promise<BedrockSpendView | null>;
  /** Conditional create; false when an alert with the same id already exists. */
  putBedrockAlertIfAbsent(alert: BedrockSpendAlert): Promise<boolean>;
  listBedrockAlerts(accountAlias: string, region: string): Promise<BedrockSpendAlert[]>;
}

export function isBedrockStore(store: unknown): store is BedrockSpendStore {
  const s = store as Partial<BedrockSpendStore> | null;
  return !!s && typeof s.putBedrockSpendView === 'function' && typeof s.putBedrockAlertIfAbsent === 'function'
    && typeof s.getBedrockSpendView === 'function' && typeof s.listBedrockAlerts === 'function';
}

/** One CloudWatch series: summed tokens per bucket for one model. */
export interface BedrockTokenSeries {
  readonly modelId: string;
  readonly kind: 'input' | 'output';
  readonly points: readonly { readonly startUtc: string; readonly tokens: number }[];
}

export interface BedrockMetricsReader {
  read(params: { startUtc: string; endUtc: string; periodSeconds: number }): Promise<BedrockTokenSeries[]>;
}

/** Strip cross-region inference-profile prefixes (us., eu., apac., global.) for pricing. */
export function normalizeModelId(modelId: string): string {
  return modelId.replace(/^(us|eu|apac|global|us-gov)\./, '');
}

export function createAwsBedrockMetricsReader(params: { region: string; client?: CloudWatchClient }): BedrockMetricsReader {
  const cw = params.client ?? new CloudWatchClient({ region: params.region });
  return {
    async read({ startUtc, endUtc, periodSeconds }) {
      const query = (id: string, metric: string) => ({
        Id: id,
        Expression: `SEARCH('{AWS/Bedrock,ModelId} MetricName="${metric}"', 'Sum', ${periodSeconds})`,
        Label: "${PROP('Dim.ModelId')}",
        ReturnData: true,
      });
      const results: MetricDataResult[] = [];
      let next: string | undefined;
      do {
        const out = await cw.send(new GetMetricDataCommand({
          StartTime: new Date(startUtc), EndTime: new Date(endUtc),
          MetricDataQueries: [query('inp', 'InputTokenCount'), query('out', 'OutputTokenCount')],
          NextToken: next,
        }));
        results.push(...(out.MetricDataResults ?? []));
        next = out.NextToken;
      } while (next);
      const series = new Map<string, { modelId: string; kind: 'input' | 'output'; points: Map<string, number> }>();
      for (const r of results) {
        const modelId = (r.Label ?? '').trim().split(/\s+/).pop() ?? '';
        if (!ModelId.safeParse(modelId).success || (r.Id !== 'inp' && r.Id !== 'out')) continue;
        const kind = r.Id === 'inp' ? 'input' : 'output';
        const k = kind + '|' + modelId;
        const s = series.get(k) ?? { modelId, kind, points: new Map<string, number>() };
        (r.Timestamps ?? []).forEach((t, i) => {
          const at = new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');
          s.points.set(at, (s.points.get(at) ?? 0) + (r.Values?.[i] ?? 0));
        });
        series.set(k, s);
      }
      return [...series.values()].map((s) => ({
        modelId: s.modelId, kind: s.kind,
        points: [...s.points.entries()].map(([startUtc, tokens]) => ({ startUtc, tokens })),
      }));
    },
  };
}

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const round = (n: number, d = 6) => Math.round(n * 10 ** d) / 10 ** d;

function priceOf(modelId: string) {
  return BEDROCK_PRICES[normalizeModelId(modelId)] ?? null;
}

/** Pure assessment: settled 5-minute buckets for the window, hourly buckets for the baseline. */
export function assessBedrockSpend(params: {
  accountAlias: string;
  region: string;
  nowUtc: string;
  fiveMinute: readonly BedrockTokenSeries[];
  hourly: readonly BedrockTokenSeries[];
}): BedrockSpendView {
  const now = Date.parse(params.nowUtc);
  const bucket = BEDROCK_RULE.bucketSeconds * 1000;
  // Latest bucket whose end is at least the settle lag in the past.
  const windowEnd = Math.floor((now - BEDROCK_RULE.settleLagSeconds * 1000) / bucket) * bucket;
  const windowStart = windowEnd - BEDROCK_RULE.windowMinutes * 60_000;
  const hour = 3_600_000;
  const baselineEnd = Math.floor(now / hour) * hour - hour;
  const baselineStart = baselineEnd - BEDROCK_RULE.baselineHours * hour;
  const perHour = 60 / BEDROCK_RULE.windowMinutes;

  const sumIn = (series: readonly BedrockTokenSeries[], modelId: string, kind: 'input' | 'output', from: number, to: number) =>
    series.filter((s) => s.modelId === modelId && s.kind === kind)
      .flatMap((s) => s.points)
      .filter((p) => { const t = Date.parse(p.startUtc); return t >= from && t < to; })
      .reduce((a, p) => a + p.tokens, 0);

  const ids = [...new Set([...params.fiveMinute, ...params.hourly].map((s) => s.modelId))].sort();
  const models: BedrockModelSpend[] = ids.map((modelId) => {
    const price = priceOf(modelId);
    const wIn = sumIn(params.fiveMinute, modelId, 'input', windowStart, windowEnd);
    const wOut = sumIn(params.fiveMinute, modelId, 'output', windowStart, windowEnd);
    const bIn = sumIn(params.hourly, modelId, 'input', baselineStart, baselineEnd);
    const bOut = sumIn(params.hourly, modelId, 'output', baselineStart, baselineEnd);
    const dIn = sumIn(params.hourly, modelId, 'input', now - 24 * hour, now);
    const dOut = sumIn(params.hourly, modelId, 'output', now - 24 * hour, now);
    const cost = (i: number, o: number) => (price ? (i * price.input + o * price.output) / 1_000_000 : null);
    const windowUsd = cost(wIn, wOut);
    const currentUsdPerHour = windowUsd === null ? null : round(windowUsd * perHour);
    const baselineUsdPerHour = price ? round(cost(bIn, bOut)! / BEDROCK_RULE.baselineHours) : null;
    const currentTokensPerHour = (wIn + wOut) * perHour;
    const baselineTokensPerHour = (bIn + bOut) / BEDROCK_RULE.baselineHours;
    const multiplier = price
      ? (baselineUsdPerHour! > 0 ? round(currentUsdPerHour! / baselineUsdPerHour!, 2) : null)
      : (baselineTokensPerHour > 0 ? round(currentTokensPerHour / baselineTokensPerHour, 2) : null);
    const windowTokens = wIn + wOut;
    const spike = price
      ? currentUsdPerHour! >= Math.max(BEDROCK_RULE.minMultiplier * baselineUsdPerHour!, BEDROCK_RULE.minUsdPerHour)
        && windowTokens >= BEDROCK_RULE.minWindowTokens
      : currentTokensPerHour >= Math.max(BEDROCK_RULE.minMultiplier * baselineTokensPerHour, BEDROCK_RULE.minUnpricedTokensPerHour);
    const status: BedrockModelSpend['status'] = spike
      ? 'spike'
      : windowTokens === 0
        ? 'idle'
        : multiplier !== null && multiplier >= 2 ? 'elevated' : 'normal';
    return {
      modelId,
      label: price?.label ?? normalizeModelId(modelId),
      priced: price !== null,
      windowInputTokens: wIn,
      windowOutputTokens: wOut,
      currentUsdPerHour,
      baselineUsdPerHour,
      currentTokensPerHour,
      baselineTokensPerHour: round(baselineTokensPerHour, 1),
      multiplier,
      last24hUsd: price ? round(cost(dIn, dOut)!) : null,
      status,
    };
  });
  return BedrockSpendViewSchema.parse({
    schemaVersion: '1.0.0',
    accountAlias: params.accountAlias,
    region: params.region,
    observedAtUtc: iso(now),
    windowStartUtc: iso(windowStart),
    windowEndUtc: iso(windowEnd),
    baselineStartUtc: iso(baselineStart),
    baselineEndUtc: iso(baselineEnd),
    priceVersion: BEDROCK_PRICE_VERSION,
    provenance: 'aws-cloudwatch-bedrock',
    models,
  });
}

export function explainBedrockSpike(m: BedrockModelSpend, region: string): string {
  const rate = m.currentUsdPerHour !== null ? `about $${m.currentUsdPerHour.toFixed(4)}/hr` : `${Math.round(m.currentTokensPerHour)} tokens/hr (unpriced model)`;
  const base = m.multiplier !== null ? `, ${m.multiplier}× its 24-hour baseline` : ', with no usage in the previous 24 hours';
  return `[${region}] ${m.label} token spend is ${rate}${base} (${m.windowInputTokens + m.windowOutputTokens} tokens in the last 15 settled minutes). `
    + 'Alert only: Credit Guard takes no automatic action on Bedrock. Check which application or agent is calling this model.';
}

export interface BedrockSweepResult {
  readonly view: BedrockSpendView;
  readonly alerts: readonly BedrockSpendAlert[];
}

/** Read, assess, store the view, and raise deduplicated alerts. No customer resource is changed. */
export async function runBedrockSweep(params: {
  reader: BedrockMetricsReader;
  store: BedrockSpendStore;
  accountAlias: string;
  region: string;
  nowUtc: string;
  notify?: (alert: BedrockSpendAlert) => Promise<void>;
}): Promise<BedrockSweepResult> {
  const now = Date.parse(params.nowUtc);
  const hour = 3_600_000;
  const [fiveMinute, hourly] = await Promise.all([
    params.reader.read({ startUtc: iso(now - 30 * 60_000), endUtc: iso(now), periodSeconds: BEDROCK_RULE.bucketSeconds }),
    params.reader.read({ startUtc: iso(Math.floor(now / hour) * hour - 26 * hour), endUtc: iso(now), periodSeconds: 3600 }),
  ]);
  const view = assessBedrockSpend({ accountAlias: params.accountAlias, region: params.region, nowUtc: params.nowUtc, fiveMinute, hourly });
  await params.store.putBedrockSpendView(view);
  const raised: BedrockSpendAlert[] = [];
  const hourKey = iso(Math.floor(now / hour) * hour);
  for (const m of view.models.filter((x) => x.status === 'spike')) {
    const alert = BedrockSpendAlertSchema.parse({
      schemaVersion: '1.0.0',
      alertId: `${hourKey}#${m.modelId}`,
      accountAlias: params.accountAlias,
      region: params.region,
      modelId: m.modelId,
      label: m.label,
      raisedAtUtc: iso(now),
      windowStartUtc: view.windowStartUtc,
      windowEndUtc: view.windowEndUtc,
      currentUsdPerHour: m.currentUsdPerHour,
      baselineUsdPerHour: m.baselineUsdPerHour,
      multiplier: m.multiplier,
      windowTokens: m.windowInputTokens + m.windowOutputTokens,
      priceVersion: view.priceVersion,
      action: 'alert-only',
      explanation: explainBedrockSpike(m, params.region),
    });
    if (!(await params.store.putBedrockAlertIfAbsent(alert))) continue;
    raised.push(alert);
    if (params.notify) await params.notify(alert);
  }
  return { view, alerts: raised };
}
