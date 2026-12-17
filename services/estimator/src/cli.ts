#!/usr/bin/env node
import {
  formatCommonIncidentBoardMarkdown,
  runDec17MilestoneCommonView,
} from './common-view.js';
import { runEc2IngestionBoardDemo } from './ec2-ingestion-entry.js';
import {
  formatCollectorComparisonMarkdown,
  runCollectorIncidentComparison,
} from './incident-entry.js';
import { formatReplayReportMarkdown, runLocalReplay } from './replay.js';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const useJson = args.includes('--json');

  if (args.includes('--view')) {
    const view = await runDec17MilestoneCommonView();
    if (useJson) {
      process.stdout.write(`${JSON.stringify(view, null, 2)}\n`);
      return;
    }
    process.stdout.write(`${formatCommonIncidentBoardMarkdown(view)}\n`);
    return;
  }

  if (args.includes('--ingest-ec2')) {
    const report = await runEc2IngestionBoardDemo();
    if (useJson) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      return;
    }
    process.stdout.write(
      `${report.markdown}\n\n## Ingestion Metrics\n- Events Received: ${report.ingestionMetrics.eventsReceived} | Observations Accepted: ${report.ingestionMetrics.observationsAccepted} | Duplicates Collapsed: ${report.ingestionMetrics.duplicateEventsCollapsed} | EC2 Resources: ${report.ingestionMetrics.ec2ResourcesTracked} | Redaction Passed: ${report.redactionCheck.passed} (rawIds=${report.redactionCheck.rawIdentifiersFound})\n`,
    );
    return;
  }

  if (args.includes('--collector')) {
    const comparison = await runCollectorIncidentComparison();
    if (useJson) {
      process.stdout.write(`${JSON.stringify(comparison, null, 2)}\n`);
      return;
    }
    process.stdout.write(`${formatCollectorComparisonMarkdown(comparison)}\n`);
    return;
  }

  const report = runLocalReplay();
  if (useJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }
  process.stdout.write(`${formatReplayReportMarkdown(report)}\n`);
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
