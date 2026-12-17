#!/usr/bin/env node
import { formatReplayReportMarkdown, runLocalReplay } from './replay.js';

function main(): void {
  const args = process.argv.slice(2);
  const report = runLocalReplay();

  if (args.includes('--json')) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }

  process.stdout.write(`${formatReplayReportMarkdown(report)}\n`);
}

main();
