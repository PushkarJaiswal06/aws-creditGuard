#!/usr/bin/env node
// Remove a Credit Guard install from an AWS account (any OS).
//
//   node scripts/uninstall-guard.mjs --account <12-digit> [--alias <name>] [--profile p]
//        [--include-demo-workload] [--apply]
//
// Without --apply it only lists what would be deleted. With --apply it:
//   1. deletes the response stack CreditGuardS02ResponseStack-<alias> (workers, Step
//      Functions, DynamoDB table, API, Cognito pool, SNS topic, rules and log groups),
//   2. with --include-demo-workload, deletes the Credit Guard demo workload stack,
//   3. empties and deletes the private bundle bucket credit-guard-<alias>-<account>.
// It never touches your own Lambda functions or EC2 instances. Opt-in tags
// (credit-guard:opt-in=true) stay on resources you tagged; remove them if you like.
// Private files under cdk.out/ are left in place.

import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
const flag = (n) => args.includes(`--${n}`);
const opt = (n) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const account = opt('account') ?? '';
const alias = opt('alias') ?? 's02-pilot';
const profile = opt('profile') ?? process.env.AWS_PROFILE;
const REGION = 'us-east-1';
if (!/^\d{12}$/.test(account) || !/^[a-z0-9-]{3,32}$/.test(alias)) {
  console.error('usage: node scripts/uninstall-guard.mjs --account <12-digit> [--alias <name>] [--profile p] [--include-demo-workload] [--apply]');
  process.exit(2);
}
const redact = (s) => String(s).replaceAll(account, '<acct>');
function aws(cmd, { allowFail = false } = {}) {
  try {
    const out = execFileSync('aws', [...cmd, '--region', REGION, '--output', 'json', ...(profile ? ['--profile', profile] : [])], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return out.trim() ? JSON.parse(out) : {};
  } catch (err) {
    if (allowFail) return { __error: String(err.stderr ?? err.message) };
    throw new Error(redact(`aws ${cmd.slice(0, 2).join(' ')} failed: ${err.stderr ?? err.message}`));
  }
}

const id = aws(['sts', 'get-caller-identity']);
if (id.Account !== account) throw new Error('Caller account does not match --account');

const stacks = [`CreditGuardConsole-${alias}`, `CreditGuardS02ResponseStack-${alias}`, ...(flag('include-demo-workload') ? ['CreditGuardS02PilotWorkload'] : [])];
const present = stacks.filter((s) => !aws(['cloudformation', 'describe-stacks', '--stack-name', s], { allowFail: true }).__error);
const bucket = `credit-guard-${alias}-${account}`;
const bucketPresent = !aws(['s3api', 'head-bucket', '--bucket', bucket], { allowFail: true }).__error;

console.log(`Credit Guard install "${alias}" in ${REGION}:`);
for (const s of stacks) console.log(`  stack  ${s.padEnd(44)} ${present.includes(s) ? 'present' : 'absent'}`);
console.log(`  bucket ${redact(bucket).padEnd(44)} ${bucketPresent ? 'present' : 'absent'}`);
if (!flag('apply')) {
  console.log('\nPlan only. Re-run with --apply to delete the items marked present.');
  process.exit(0);
}

const t0 = Date.now();
// The response stack first: it holds the workers that could act on the workload.
for (const s of present) {
  console.log(`==> Deleting ${s} ...`);
  aws(['cloudformation', 'delete-stack', '--stack-name', s]);
  aws(['cloudformation', 'wait', 'stack-delete-complete', '--stack-name', s]);
  console.log(`    deleted`);
}
if (bucketPresent) {
  console.log(`==> Emptying and deleting the private bundle bucket ...`);
  execFileSync('aws', ['s3', 'rm', `s3://${bucket}`, '--recursive', '--region', REGION, ...(profile ? ['--profile', profile] : [])], { stdio: 'ignore' });
  aws(['s3api', 'delete-bucket', '--bucket', bucket]);
  console.log('    deleted');
}
console.log(`\nCredit Guard "${alias}" removed in ${((Date.now() - t0) / 1000).toFixed(0)} s. Your own workloads were not changed.`);
