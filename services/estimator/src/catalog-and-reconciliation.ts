import {
  SCHEMA_VERSION_V1,
  type Forecast,
  type ServiceId,
} from '@credit-guard/contracts';

export interface ExtendedMeterRate {
  readonly meterId: string;
  readonly service: ServiceId | 'aws-bedrock' | 'aws-vpc' | 'aws-cloudwatch-logs' | 'aws-rds';
  readonly region: string;
  readonly unit: string;
  readonly rateUsd: number;
  readonly priceVersion: string;
}

export const EXTENDED_PRICE_CATALOG_V2: readonly ExtendedMeterRate[] = [
  { meterId: 'lambda-requests', service: 'aws-lambda', region: 'us-east-1', unit: 'requests', rateUsd: 0.0000002, priceVersion: 'extended-v2.0.0' },
  { meterId: 'lambda-duration', service: 'aws-lambda', region: 'us-east-1', unit: 'gb-seconds', rateUsd: 0.0000166667, priceVersion: 'extended-v2.0.0' },
  { meterId: 'ec2-compute-t3-micro', service: 'aws-ec2', region: 'us-east-1', unit: 'instance-hours', rateUsd: 0.0104, priceVersion: 'extended-v2.0.0' },
  { meterId: 'ec2-ebs-gp3', service: 'aws-ec2', region: 'us-east-1', unit: 'gb-months', rateUsd: 0.08, priceVersion: 'extended-v2.0.0' },
  { meterId: 'ec2-ebs-io2', service: 'aws-ec2', region: 'us-east-1', unit: 'gb-months', rateUsd: 0.125, priceVersion: 'extended-v2.0.0' },
  { meterId: 'ec2-ipv4-public', service: 'aws-ec2', region: 'us-east-1', unit: 'ip-hours', rateUsd: 0.005, priceVersion: 'extended-v2.0.0' },
  { meterId: 'bedrock-input-tokens', service: 'aws-bedrock', region: 'us-east-1', unit: '1k-tokens', rateUsd: 0.003, priceVersion: 'extended-v2.0.0' },
  { meterId: 'bedrock-output-tokens', service: 'aws-bedrock', region: 'us-east-1', unit: '1k-tokens', rateUsd: 0.015, priceVersion: 'extended-v2.0.0' },
  { meterId: 'nat-gateway-hour', service: 'aws-vpc', region: 'us-east-1', unit: 'gateway-hours', rateUsd: 0.045, priceVersion: 'extended-v2.0.0' },
  { meterId: 'nat-data-processed-gb', service: 'aws-vpc', region: 'us-east-1', unit: 'gb', rateUsd: 0.045, priceVersion: 'extended-v2.0.0' },
  { meterId: 'logs-ingested-gb', service: 'aws-cloudwatch-logs', region: 'us-east-1', unit: 'gb', rateUsd: 0.5, priceVersion: 'extended-v2.0.0' },
  { meterId: 'rds-db-t4g-micro', service: 'aws-rds', region: 'us-east-1', unit: 'db-hours', rateUsd: 0.016, priceVersion: 'extended-v2.0.0' },
];

export interface CalibrationUsageLine {
  readonly meterId: string;
  readonly region: string;
  readonly unit: string;
  readonly quantity: number;
}

export interface CalibrationReferenceCase {
  readonly configId: string;
  readonly service: string;
  readonly usage: readonly CalibrationUsageLine[];
  readonly calculatorUsd: number;
  readonly referenceSource: string;
}

export interface CalibrationBenchmarkEntry {
  readonly configId: string;
  readonly service: string;
  readonly modeledUsd: number | null;
  readonly calculatorUsd: number;
  readonly errorPercent: number | null;
  readonly coverageStatus: 'complete' | 'unsupported-rate';
  readonly referenceSource: string;
  readonly withinTarget15Pct: boolean;
}

export const CALIBRATION_REFERENCE_CASES: readonly CalibrationReferenceCase[] = [
  {
    configId: 'cfg-01-lambda-rehearsal',
    service: 'aws-lambda',
    usage: [
      { meterId: 'lambda-requests', region: 'us-east-1', unit: 'requests', quantity: 600_000 },
      { meterId: 'lambda-duration', region: 'us-east-1', unit: 'gb-seconds', quantity: 1_800_000 },
    ],
    calculatorUsd: 30.12,
    referenceSource: 'archived-aws-calculator-snapshot-2026-12',
  },
  {
    configId: 'cfg-02-lambda-steady',
    service: 'aws-lambda',
    usage: [
      { meterId: 'lambda-requests', region: 'us-east-1', unit: 'requests', quantity: 200_000 },
      { meterId: 'lambda-duration', region: 'us-east-1', unit: 'gb-seconds', quantity: 72_000 },
    ],
    calculatorUsd: 1.25,
    referenceSource: 'archived-aws-calculator-snapshot-2026-12',
  },
  {
    configId: 'cfg-03-ec2-t3-micro-gp3',
    service: 'aws-ec2',
    usage: [
      { meterId: 'ec2-compute-t3-micro', region: 'us-east-1', unit: 'instance-hours', quantity: 720 },
      { meterId: 'ec2-ebs-gp3', region: 'us-east-1', unit: 'gb-months', quantity: 8 },
    ],
    calculatorUsd: 8.20,
    referenceSource: 'archived-aws-calculator-snapshot-2026-12',
  },
  {
    configId: 'cfg-04-ec2-io2-ipv4',
    service: 'aws-ec2',
    usage: [
      { meterId: 'ec2-compute-t3-micro', region: 'us-east-1', unit: 'instance-hours', quantity: 720 },
      { meterId: 'ec2-ebs-io2', region: 'us-east-1', unit: 'gb-months', quantity: 70 },
      { meterId: 'ec2-ipv4-public', region: 'us-east-1', unit: 'ip-hours', quantity: 720 },
    ],
    calculatorUsd: 19.80,
    referenceSource: 'archived-aws-calculator-snapshot-2026-12',
  },
  {
    configId: 'cfg-05-bedrock-sonnet',
    service: 'aws-bedrock',
    usage: [
      { meterId: 'bedrock-input-tokens', region: 'us-east-1', unit: '1k-tokens', quantity: 1000 },
      { meterId: 'bedrock-output-tokens', region: 'us-east-1', unit: '1k-tokens', quantity: 1000 },
    ],
    calculatorUsd: 18.00,
    referenceSource: 'archived-aws-calculator-snapshot-2026-12',
  },
  {
    configId: 'cfg-06-bedrock-spike',
    service: 'aws-bedrock',
    usage: [
      { meterId: 'bedrock-input-tokens', region: 'us-east-1', unit: '1k-tokens', quantity: 5000 },
      { meterId: 'bedrock-output-tokens', region: 'us-east-1', unit: '1k-tokens', quantity: 2000 },
    ],
    calculatorUsd: 45.00,
    referenceSource: 'archived-aws-calculator-snapshot-2026-12',
  },
  {
    configId: 'cfg-07-nat-egress-light',
    service: 'aws-vpc',
    usage: [
      { meterId: 'nat-gateway-hour', region: 'us-east-1', unit: 'gateway-hours', quantity: 720 },
      { meterId: 'nat-data-processed-gb', region: 'us-east-1', unit: 'gb', quantity: 100 },
    ],
    calculatorUsd: 37.00,
    referenceSource: 'archived-aws-calculator-snapshot-2026-12',
  },
  {
    configId: 'cfg-08-nat-egress-heavy',
    service: 'aws-vpc',
    usage: [
      { meterId: 'nat-gateway-hour', region: 'us-east-1', unit: 'gateway-hours', quantity: 720 },
      { meterId: 'nat-data-processed-gb', region: 'us-east-1', unit: 'gb', quantity: 2000 },
    ],
    calculatorUsd: 123.00,
    referenceSource: 'archived-aws-calculator-snapshot-2026-12',
  },
  {
    configId: 'cfg-09-cw-logs-10gb',
    service: 'aws-cloudwatch-logs',
    usage: [
      { meterId: 'logs-ingested-gb', region: 'us-east-1', unit: 'gb', quantity: 10 },
    ],
    calculatorUsd: 5.00,
    referenceSource: 'archived-aws-calculator-snapshot-2026-12',
  },
  {
    configId: 'cfg-10-rds-t4g-micro',
    service: 'aws-rds',
    usage: [
      { meterId: 'rds-db-t4g-micro', region: 'us-east-1', unit: 'db-hours', quantity: 730 },
    ],
    calculatorUsd: 11.70,
    referenceSource: 'archived-aws-calculator-snapshot-2026-12',
  },
];

function lookupExtendedRate(
  catalog: readonly ExtendedMeterRate[],
  meterId: string,
  region: string,
  unit: string,
): ExtendedMeterRate | null {
  return (
    catalog.find((r) => r.meterId === meterId && r.region === region && r.unit === unit) ?? null
  );
}

/**
 * FR-04: Evaluates 10 archived usage configurations by computing modeled USD from
 * the versioned price catalog rates (never hardcoded modeled totals), comparing
 * against independent AWS Pricing Calculator reference snapshots.
 */
export function runPricingCalibrationBenchmark(params?: {
  readonly catalog?: readonly ExtendedMeterRate[];
  readonly cases?: readonly CalibrationReferenceCase[];
}): readonly CalibrationBenchmarkEntry[] {
  const catalog = params?.catalog ?? EXTENDED_PRICE_CATALOG_V2;
  const cases = params?.cases ?? CALIBRATION_REFERENCE_CASES;

  return cases.map((c) => {
    let total = 0;
    let missingRate = false;
    for (const line of c.usage) {
      const rate = lookupExtendedRate(catalog, line.meterId, line.region, line.unit);
      if (!rate) {
        missingRate = true;
        break;
      }
      total += line.quantity * rate.rateUsd;
    }
    if (missingRate) {
      return {
        configId: c.configId,
        service: c.service,
        modeledUsd: null,
        calculatorUsd: c.calculatorUsd,
        errorPercent: null,
        coverageStatus: 'unsupported-rate',
        referenceSource: c.referenceSource,
        withinTarget15Pct: false,
      };
    }
    const modeledUsd = Number(total.toFixed(4));
    const errorPercent =
      c.calculatorUsd === 0
        ? modeledUsd === 0
          ? 0
          : 100
        : Number(((Math.abs(modeledUsd - c.calculatorUsd) / c.calculatorUsd) * 100).toFixed(4));
    return {
      configId: c.configId,
      service: c.service,
      modeledUsd,
      calculatorUsd: c.calculatorUsd,
      errorPercent,
      coverageStatus: 'complete',
      referenceSource: c.referenceSource,
      withinTarget15Pct: errorPercent <= 15,
    };
  });
}

export interface ReconciliationResult {
  readonly forecastId: string;
  readonly modeledUsd: number;
  readonly billedUsd: number;
  readonly absoluteDeltaUsd: number;
  readonly relativeDriftPercent: number | null;
  readonly zeroDenominator: boolean;
  readonly driftFlagged: boolean;
  readonly reconciledAtUtc: string;
}

/**
 * FR-09 / EXT-04: Daily like-for-like reconciliation flagging >30% drift,
 * reporting absolute delta and handling zero modeled denominator explicitly.
 */
export function reconcileForecastVsBilled(params: {
  readonly forecast: Pick<Forecast, 'forecastId'>;
  readonly modeledUsd: number;
  readonly billedUsd: number;
  readonly reconciledAtUtc: string;
}): ReconciliationResult {
  const absoluteDeltaUsd = Number(Math.abs(params.billedUsd - params.modeledUsd).toFixed(6));
  if (params.modeledUsd === 0) {
    return {
      forecastId: params.forecast.forecastId,
      modeledUsd: 0,
      billedUsd: params.billedUsd,
      absoluteDeltaUsd,
      relativeDriftPercent: null,
      zeroDenominator: true,
      driftFlagged: params.billedUsd > 0,
      reconciledAtUtc: params.reconciledAtUtc,
    };
  }
  const relativeDriftPercent = Number(
    ((absoluteDeltaUsd / params.modeledUsd) * 100).toFixed(4),
  );
  return {
    forecastId: params.forecast.forecastId,
    modeledUsd: params.modeledUsd,
    billedUsd: params.billedUsd,
    absoluteDeltaUsd,
    relativeDriftPercent,
    zeroDenominator: false,
    driftFlagged: relativeDriftPercent > 30,
    reconciledAtUtc: params.reconciledAtUtc,
  };
}

export interface BenchmarkCsvRow {
  readonly scenarioId: string;
  readonly version: string;
  readonly costUsd: number;
  readonly sampleSize: number;
  readonly provenance: 'aws-live' | 'synthetic-fixture';
}

/**
 * FR-24: Generates reproducible CSV benchmark output with version, cost, sample size, and provenance.
 */
export function formatBenchmarkCsv(rows: readonly BenchmarkCsvRow[]): string {
  const header = 'scenarioId,version,costUsd,sampleSize,provenance';
  const lines = rows.map(
    (r) =>
      `${r.scenarioId},${r.version},${r.costUsd.toFixed(6)},${r.sampleSize},${r.provenance}`,
  );
  return [header, ...lines].join('\n');
}

export interface GuardOperatingCostBreakdown {
  readonly schemaVersion: string;
  readonly intervalLabel: string;
  readonly lambdaCostUsd: number;
  readonly cloudWatchCostUsd: number;
  readonly dynamoDbCostUsd: number;
  readonly stepFunctionsCostUsd: number;
  readonly totalCostUsd: number;
  readonly targetMonthlyUsd: number;
  readonly withinTarget: boolean;
}

/**
 * FR-26: Displays Credit Guard's own monitoring/workflow operating cost by service and interval
 * against an explicit dollar target.
 */
export function estimateGuardOperatingCost(params: {
  readonly intervalLabel: string;
  readonly lambdaInvocations: number;
  readonly cwMetricQueries: number;
  readonly ddbWrites: number;
  readonly sfnTransitions: number;
  readonly targetMonthlyUsd: number;
}): GuardOperatingCostBreakdown {
  const lambdaCostUsd = Number((params.lambdaInvocations * 0.0000005).toFixed(6));
  const cloudWatchCostUsd = Number((params.cwMetricQueries * 0.00001).toFixed(6));
  const dynamoDbCostUsd = Number((params.ddbWrites * 0.00000125).toFixed(6));
  const stepFunctionsCostUsd = Number((params.sfnTransitions * 0.000025).toFixed(6));
  const totalCostUsd = Number(
    (lambdaCostUsd + cloudWatchCostUsd + dynamoDbCostUsd + stepFunctionsCostUsd).toFixed(6),
  );
  return {
    schemaVersion: SCHEMA_VERSION_V1,
    intervalLabel: params.intervalLabel,
    lambdaCostUsd,
    cloudWatchCostUsd,
    dynamoDbCostUsd,
    stepFunctionsCostUsd,
    totalCostUsd,
    targetMonthlyUsd: params.targetMonthlyUsd,
    withinTarget: totalCostUsd <= params.targetMonthlyUsd,
  };
}

export interface ExtendedServiceAssessment {
  readonly service: 'aws-bedrock' | 'aws-vpc' | 'aws-cloudwatch-logs' | 'aws-rds' | 'aws-api-gateway';
  readonly region: string;
  readonly resourceId: string;
  readonly hourlyCostUsd: number | null;
  readonly coverageStatus: 'complete' | 'unsupported-rate';
  readonly priceVersion: string | null;
  readonly eligibleForContainment: boolean;
  readonly recommendedAction: string;
  readonly mode: 'ask';
  readonly dryRun: true;
  readonly reason: string;
}

/**
 * S03 / EXT-05: Evaluates Bedrock token attribution, NAT/egress, CloudWatch Logs,
 * RDS idle, or API Gateway throttling strictly from matched regional catalog rates.
 * Prices usage independently of protectionStatus and returns unsupported coverage
 * rather than applying inline cross-region fallback rates.
 */
export function evaluateExtendedServiceIncident(params: {
  readonly service: 'aws-bedrock' | 'aws-vpc' | 'aws-cloudwatch-logs' | 'aws-rds' | 'aws-api-gateway';
  readonly region: string;
  readonly resourceId: string;
  readonly protectionStatus: 'protected' | 'opted-in' | 'unmanaged';
  readonly primaryUnitsPerHour: number;
  readonly secondaryUnitsPerHour?: number;
  readonly catalog?: readonly ExtendedMeterRate[];
  readonly primaryMeterId?: string;
  readonly secondaryMeterId?: string;
}): ExtendedServiceAssessment {
  const catalog = params.catalog ?? EXTENDED_PRICE_CATALOG_V2;
  let primaryRate: ExtendedMeterRate | null = null;
  let secondaryRate: ExtendedMeterRate | null = null;
  let defaultAction = 'notify-operator-review';

  if (params.service === 'aws-bedrock') {
    primaryRate = lookupExtendedRate(catalog, params.primaryMeterId ?? 'bedrock-input-tokens', params.region, '1k-tokens');
    secondaryRate = params.secondaryUnitsPerHour
      ? lookupExtendedRate(catalog, params.secondaryMeterId ?? 'bedrock-output-tokens', params.region, '1k-tokens')
      : null;
    defaultAction = 'propose-bedrock-token-quota-throttle';
  } else if (params.service === 'aws-vpc') {
    primaryRate = lookupExtendedRate(catalog, params.primaryMeterId ?? 'nat-gateway-hour', params.region, 'gateway-hours');
    secondaryRate = params.secondaryUnitsPerHour
      ? lookupExtendedRate(catalog, params.secondaryMeterId ?? 'nat-data-processed-gb', params.region, 'gb')
      : null;
    defaultAction = 'propose-nat-egress-endpoint-review';
  } else if (params.service === 'aws-cloudwatch-logs') {
    primaryRate = lookupExtendedRate(catalog, params.primaryMeterId ?? 'logs-ingested-gb', params.region, 'gb');
    defaultAction = 'propose-log-retention-and-sampling-cap';
  } else if (params.service === 'aws-rds') {
    primaryRate = lookupExtendedRate(catalog, params.primaryMeterId ?? 'rds-db-t4g-micro', params.region, 'db-hours');
    defaultAction = 'propose-rds-idle-stop-ask';
  } else {
    primaryRate = lookupExtendedRate(catalog, params.primaryMeterId ?? 'apigw-requests', params.region, 'requests');
    defaultAction = 'propose-apigw-stage-throttle-ask';
  }

  const missingSecondary = (params.secondaryUnitsPerHour ?? 0) > 0 && secondaryRate === null;
  if (!primaryRate || missingSecondary) {
    return {
      service: params.service,
      region: params.region,
      resourceId: params.resourceId,
      hourlyCostUsd: null,
      coverageStatus: 'unsupported-rate',
      priceVersion: null,
      eligibleForContainment: false,
      recommendedAction:
        params.protectionStatus === 'protected'
          ? 'preserve-protected-workload'
          : 'notify-missing-regional-rate',
      mode: 'ask',
      dryRun: true,
      reason: `Unsupported regional rate for ${params.service} in ${params.region}; no cross-region fallback applied.`,
    };
  }

  const hourlyCostUsd = Number(
    (
      params.primaryUnitsPerHour * primaryRate.rateUsd +
      (params.secondaryUnitsPerHour ?? 0) * (secondaryRate?.rateUsd ?? 0)
    ).toFixed(6),
  );

  if (params.protectionStatus === 'protected') {
    return {
      service: params.service,
      region: params.region,
      resourceId: params.resourceId,
      hourlyCostUsd,
      coverageStatus: 'complete',
      priceVersion: primaryRate.priceVersion,
      eligibleForContainment: false,
      recommendedAction: 'preserve-protected-workload',
      mode: 'ask',
      dryRun: true,
      reason: `Protected workload preserved without containment action (estimated spend $${hourlyCostUsd.toFixed(4)}/hr in ${params.region}).`,
    };
  }

  return {
    service: params.service,
    region: params.region,
    resourceId: params.resourceId,
    hourlyCostUsd,
    coverageStatus: 'complete',
    priceVersion: primaryRate.priceVersion,
    eligibleForContainment: params.protectionStatus === 'opted-in' && hourlyCostUsd > 0,
    recommendedAction: defaultAction,
    mode: 'ask',
    dryRun: true,
    reason: `Attributed ${params.service} spend at $${hourlyCostUsd.toFixed(4)}/hr in ${params.region} (${primaryRate.priceVersion}).`,
  };
}
