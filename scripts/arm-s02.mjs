#!/usr/bin/env node
// Arms or disarms live mutations on the S02 pilot for ONE Lambda ARN and at most
// 60 minutes, by setting the kill-switch environment on the two writing workers
// (ExecuteCapWorker, ExecuteUndoWorker). Owner's typed authorization required.
//
//   node scripts/arm-s02.mjs --account <id> [--alias a] [--profile p]     # show current arming state (read-only)
//   node scripts/arm-s02.mjs --account <id> --arm --minutes 45 --confirm-arn <exact allowed ARN>
//   node scripts/arm-s02.mjs --account <id> --arm --minutes 30 --ec2 --confirm-ec2 opted-in-only
//   node scripts/arm-s02.mjs --account <id> --disarm
//
// --ec2 arms EC2 Stop/Start for the same window. EC2 writes are still limited by IAM to
// instances tagged credit-guard:opt-in=true (never credit-guard:protected=true), and each one
// needs an MFA approval of the exact proposal. EC2-only arming leaves Lambda writes disarmed.
//
// The executor still requires Cedar allow, an MFA-approved digest-bound proposal,
// trusted control dryRun=false, and re-reads current state before any write.
// Any later deploy-s02.mjs run resets both workers to disarmed.

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const args = process.argv.slice(2);
const opt = (n) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const flag = (n) => args.includes(`--${n}`);
const account = opt('account') ?? '';
const profile = opt('profile') ?? process.env.AWS_PROFILE;
if (!/^\d{12}$/.test(account)) {
  console.error('usage: node scripts/arm-s02.mjs --account <id> [--arm --minutes N --confirm-arn ARN | --disarm]');
  process.exit(2);
}
const redact = (s) => String(s).replaceAll(account, '<acct>');
const aws = (cmd) =>
  JSON.parse(
    execFileSync('aws', [...cmd, '--region', 'us-east-1', '--output', 'json', ...(profile ? ['--profile', profile] : [])], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }) || '{}',
  );

const id = aws(['sts', 'get-caller-identity']);
if (id.Account !== account) throw new Error('Caller account does not match --account');

// Installs other than the pilot keep their private files under cdk.out/private-<alias>.
const alias = opt('alias') ?? 's02-pilot';
if (!/^[a-z0-9-]{3,32}$/.test(alias)) throw new Error('--alias must be 3-32 lowercase letters, digits or hyphens');
const PRIV = resolve(alias === 's02-pilot' ? 'cdk.out/s02-private' : `cdk.out/private-${alias}`);
const resources = JSON.parse(readFileSync(resolve(PRIV, 'response-resources.json'), 'utf8'));
const workers = resources.filter(
  (r) => r.ResourceType === 'AWS::Lambda::Function' && /^(ExecuteCapWorker|ExecuteUndoWorker)/.test(r.LogicalResourceId),
);
if (workers.length !== 2) throw new Error(`Expected 2 writing workers, found ${workers.length}`);

const state = workers.map((w) => {
  const cfg = aws(['lambda', 'get-function-configuration', '--function-name', w.PhysicalResourceId]);
  return { name: w.PhysicalResourceId, logical: w.LogicalResourceId, env: cfg.Environment?.Variables ?? {} };
});
const allowedArns = new Set(state.map((s) => s.env.CREDIT_GUARD_ALLOWED_MUTATION_ARN));
if (allowedArns.size !== 1) throw new Error('Writing workers disagree on the allowed mutation ARN');
const allowedArn = [...allowedArns][0];

const show = () =>
  state.forEach((s) =>
    console.log(
      `${s.logical.padEnd(32)} lambda=${s.env.CREDIT_GUARD_MUTATIONS_ENABLED} ec2=${s.env.CREDIT_GUARD_EC2_ARMED ?? 'n/a'} armedAt=${s.env.CREDIT_GUARD_MUTATIONS_ARMED_AT_UTC} armedUntil=${s.env.CREDIT_GUARD_MUTATIONS_ARMED_UNTIL_UTC}`,
    ),
  );
console.log(`Allowed ARN: ${redact(allowedArn)}`);
show();

let next = null;
if (flag('arm')) {
  const minutes = Number(opt('minutes'));
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 60) throw new Error('--minutes must be an integer 1..60');
  const armLambda = opt('confirm-arn') !== undefined;
  const armEc2 = flag('ec2');
  if (!armLambda && !armEc2) throw new Error('Give --confirm-arn <allowed ARN> (Lambda) and/or --ec2 --confirm-ec2 opted-in-only');
  if (armLambda && opt('confirm-arn') !== allowedArn) throw new Error('--confirm-arn must exactly equal the allowed ARN');
  if (armEc2 && opt('confirm-ec2') !== 'opted-in-only') throw new Error('--ec2 requires --confirm-ec2 opted-in-only');
  if (armEc2 && state.some((s) => s.env.CREDIT_GUARD_EC2_ENABLED !== 'true')) throw new Error('EC2 response is not deployed on the writing workers');
  const now = new Date();
  next = {
    CREDIT_GUARD_MUTATIONS_ENABLED: armLambda ? 'true' : 'false',
    ...(armEc2 ? { CREDIT_GUARD_EC2_ARMED: 'true' } : {}),
    CREDIT_GUARD_MUTATIONS_ARMED_AT_UTC: now.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    CREDIT_GUARD_MUTATIONS_ARMED_UNTIL_UTC: new Date(now.getTime() + minutes * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
  };
} else if (flag('disarm')) {
  next = {
    CREDIT_GUARD_MUTATIONS_ENABLED: 'false',
    ...(state.some((s) => s.env.CREDIT_GUARD_EC2_ARMED !== undefined) ? { CREDIT_GUARD_EC2_ARMED: 'false' } : {}),
    CREDIT_GUARD_MUTATIONS_ARMED_AT_UTC: '1970-01-01T00:00:00Z',
    CREDIT_GUARD_MUTATIONS_ARMED_UNTIL_UTC: '1970-01-01T00:00:00Z',
  };
}
if (!next) process.exit(0);

for (const s of state) {
  const env = { ...s.env, ...next };
  aws(['lambda', 'update-function-configuration', '--function-name', s.name, '--environment', JSON.stringify({ Variables: env })]);
  execFileSync('aws', ['lambda', 'wait', 'function-updated-v2', '--function-name', s.name, '--region', 'us-east-1', ...(profile ? ['--profile', profile] : [])]);
  s.env = aws(['lambda', 'get-function-configuration', '--function-name', s.name]).Environment.Variables;
}
console.log(flag('arm') ? '\nARMED (read back):' : '\nDISARMED (read back):');
show();
writeFileSync(
  resolve(PRIV, 'arming-log.json'),
  JSON.stringify({ atUtc: new Date().toISOString(), action: flag('arm') ? 'arm' : 'disarm', ...next }, null, 2),
);
