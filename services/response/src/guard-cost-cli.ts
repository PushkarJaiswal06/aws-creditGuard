import { readFileSync, writeFileSync } from 'node:fs';
import { createAwsSdkCloudWatchClient } from '@credit-guard/collectors';
import {
  collectGuardOperatingCost,
  type GuardOperatingCostReport,
} from './guard-operating-cost.js';
import { createSfnTransitionCounter, resourcesFromStack, type StackResource } from './guard-cost-aws.js';

/**
 * FR-26 operator CLI: measures the deployed Guard's own operating cost from
 * CloudWatch over a UTC window. Reads deployed resource names from a private
 * CloudFormation resource listing; prints a redacted table and writes the full
 * report to the given private output path. Read-only.
 *
 * Usage: node dist/guard-cost-cli.js <resources.json> <accountId> <startUtc> <endUtc> <out.json> [targetMonthlyUsd]
 */

export function formatGuardCostTable(report: GuardOperatingCostReport): string {
  const rows = report.lines.map(
    (l) =>
      `${l.service.padEnd(15)} ${l.meter.padEnd(38)} ${String(l.quantity ?? 'unknown').padStart(12)} ${l.unit.padEnd(14)} ${
        l.costUsd === null ? 'unknown'.padStart(12) : `$${l.costUsd.toFixed(6)}`.padStart(12)
      }  ${l.provenance}`,
  );
  return [
    `Guard operating cost ${report.windowStartUtc} .. ${report.windowEndUtc} (${report.windowHours} h, ${report.priceVersion})`,
    ...rows,
    `Known total: $${report.knownTotalUsd.toFixed(6)}  coverage=${report.coverage}`,
    `Linear 730 h projection: $${report.projectedMonthlyUsd.toFixed(4)}/month vs target $${report.targetMonthlyUsd} -> ${
      report.withinTarget === null ? 'unknown (partial coverage)' : report.withinTarget ? 'within target' : 'OVER target'
    }`,
  ].join('\n');
}

const entryArg = process.argv[1]?.replace(/\\/g, '/') ?? '';
if (entryArg.endsWith('/guard-cost-cli.js')) {
  const [resourcesPath, accountId, startUtc, endUtc, outPath, target] = process.argv.slice(2);
  if (!resourcesPath || !accountId || !startUtc || !endUtc || !outPath) {
    console.error('usage: guard-cost-cli <resources.json> <accountId> <startUtc> <endUtc> <out.json> [targetMonthlyUsd]');
    process.exit(2);
  }
  const region = 'us-east-1';
  const resources = resourcesFromStack(JSON.parse(readFileSync(resourcesPath, 'utf8')) as StackResource[]);
  const report = await collectGuardOperatingCost({
    metricsClient: createAwsSdkCloudWatchClient({ region, expectedAwsAccountId: accountId }),
    resources,
    windowStartUtc: startUtc,
    windowEndUtc: endUtc,
    targetMonthlyUsd: Number(target ?? 5),
    ...(resources.stateMachineArn ? { transitionCounter: createSfnTransitionCounter(region) } : {}),
  });
  writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log(formatGuardCostTable(report));
}
