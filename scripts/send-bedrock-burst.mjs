#!/usr/bin/env node
// Demo trigger for the Bedrock token-spend detector: a bounded burst of Amazon Nova Micro
// calls from YOUR credentials, so CloudWatch AWS/Bedrock token metrics show a spike that the
// scheduled sweep turns into an alert-only email and a console panel row.
//
//   node scripts/send-bedrock-burst.mjs --profile <p> [--calls 80] [--parallel 4]
//
// At most 100 calls of up to 500 output tokens each on amazon.nova-micro-v1:0 in us-east-1.
// Cost at list price ($0.035 / $0.14 per 1M input/output tokens): about USD 0.006 for 80 calls.
// Credit Guard itself never changes Bedrock; this script only invokes the model.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const args = process.argv.slice(2);
const opt = (n) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const profile = opt('profile') ?? process.env.AWS_PROFILE;
const calls = Number(opt('calls') ?? 80);
const parallel = Number(opt('parallel') ?? 4);
const MODEL = 'amazon.nova-micro-v1:0';
if (!profile) throw new Error('--profile is required (the burst runs with your own credentials)');
if (!Number.isInteger(calls) || calls < 1 || calls > 100) throw new Error('--calls must be 1-100');
if (!Number.isInteger(parallel) || parallel < 1 || parallel > 8) throw new Error('--parallel must be 1-8');

const topics = ['a lighthouse keeper', 'a lost satellite', 'a night market', 'a glacier', 'a chess club', 'a desert rover', 'an old ferry', 'a city garden'];
let input = 0;
let output = 0;
let failed = 0;
let next = 0;

async function one(i) {
  const messages = JSON.stringify([
    { role: 'user', content: [{ text: `Write a 350-word short story about ${topics[i % topics.length]}. Story #${i}.` }] },
  ]);
  try {
    const { stdout } = await run('aws', [
      'bedrock-runtime', 'converse', '--model-id', MODEL, '--messages', messages,
      '--inference-config', JSON.stringify({ maxTokens: 500 }),
      '--region', 'us-east-1', '--output', 'json', '--profile', profile,
    ], { maxBuffer: 4 * 1024 * 1024 });
    const usage = JSON.parse(stdout).usage ?? {};
    input += usage.inputTokens ?? 0;
    output += usage.outputTokens ?? 0;
  } catch (error) {
    failed += 1;
    if (failed === 1) console.error(`first failure: ${String(error.stderr ?? error.message).split('\n')[0].slice(0, 200)}`);
    if (failed >= 5) throw new Error('5 calls failed; stopping (check Bedrock model access for Nova Micro in us-east-1)');
  }
}

const started = Date.now();
await Promise.all(
  Array.from({ length: parallel }, async () => {
    while (next < calls) {
      const i = next++;
      await one(i);
      if ((i + 1) % 20 === 0) console.log(`${i + 1}/${calls} calls · ${input} input + ${output} output tokens`);
    }
  }),
);
const usd = (input * 0.035 + output * 0.14) / 1_000_000;
console.log(`Done in ${Math.round((Date.now() - started) / 1000)} s: ${calls - failed} ok, ${failed} failed, ${input} input + ${output} output tokens, about $${usd.toFixed(4)} at list price.`);
console.log('Expect the Credit Guard Bedrock alert email and a red "Spike" row in the console within about 5-15 minutes.');
