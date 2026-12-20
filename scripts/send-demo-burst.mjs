#!/usr/bin/env node
// Send a bounded burst of messages to Credit Guard's OWN demo workload queue
// (the SQS trigger of credit-guard-s02-pilot-rehearsal, created by setup-guard
// --with-demo-workload) so the scheduled sweep has a real Lambda spike to find.
//
//   node scripts/send-demo-burst.mjs [--profile p] [--batches 6] [--interval-seconds 50]
//
// Each batch is 10 messages; at most 10 batches (100 messages). It never touches
// any other queue or function. Expect a proposal + email about 4-10 minutes after
// the burst starts (the sweep waits for a settled 5-minute CloudWatch bucket).
// Cost: a few hundred Lambda invocations of the demo function, well under USD 0.01.

import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const args = process.argv.slice(2);
const opt = (n) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const profile = opt('profile') ?? process.env.AWS_PROFILE;
const alias = opt('alias') ?? 's02-pilot';
const batches = Number(opt('batches') ?? 6);
const intervalSeconds = Number(opt('interval-seconds') ?? 50);
const DEMO_FN = 'credit-guard-s02-pilot-rehearsal';
if (!Number.isInteger(batches) || batches < 1 || batches > 10) throw new Error('--batches must be 1-10 (10 messages each)');
if (!Number.isFinite(intervalSeconds) || intervalSeconds < 5 || intervalSeconds > 120) throw new Error('--interval-seconds must be 5-120');

function aws(cmd) {
  const out = execFileSync('aws', [...cmd, '--region', 'us-east-1', '--output', 'json', ...(profile ? ['--profile', profile] : [])], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return out.trim() ? JSON.parse(out) : {};
}

const mappings = aws(['lambda', 'list-event-source-mappings', '--function-name', DEMO_FN]).EventSourceMappings ?? [];
const queueArn = mappings.map((m) => m.EventSourceArn).find((a) => typeof a === 'string' && a.startsWith('arn:aws:sqs:'));
if (!queueArn) throw new Error(`${DEMO_FN} has no SQS trigger; install with setup-guard --with-demo-workload first`);
const queueName = queueArn.split(':').pop();
const queueUrl = aws(['sqs', 'get-queue-url', '--queue-name', queueName]).QueueUrl;

const startUtc = new Date().toISOString();
console.log(`==> Burst to the demo queue: ${batches} x 10 messages, ${intervalSeconds} s apart (started ${startUtc})`);
let sent = 0;
for (let b = 1; b <= batches; b += 1) {
  const t = Date.now();
  const entries = Array.from({ length: 10 }, (_, i) => ({ Id: `m${b}-${i}`, MessageBody: `credit-guard-demo-${t}-${b}-${i}` }));
  const res = aws(['sqs', 'send-message-batch', '--queue-url', queueUrl, '--entries', JSON.stringify(entries)]);
  sent += (res.Successful ?? []).length;
  console.log(`    batch ${b}/${batches}: ${(res.Successful ?? []).length} sent`);
  if (b < batches) await new Promise((r) => setTimeout(r, intervalSeconds * 1000));
}
const endUtc = new Date().toISOString();
const dir = resolve(alias === 's02-pilot' ? 'cdk.out/s02-private' : `cdk.out/private-${alias}`);
mkdirSync(dir, { recursive: true });
writeFileSync(resolve(dir, 'burst-window.json'), JSON.stringify({ startUtc, endUtc, messages: sent }, null, 2));
console.log(`==> Sent ${sent} messages (${startUtc} to ${endUtc}). Watch for the alert email and the console incident in about 4-10 minutes.`);
