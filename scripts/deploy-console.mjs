#!/usr/bin/env node
// Deploy (or update) the hosted Credit Guard operator console for an installed stack.
//
//   node scripts/deploy-console.mjs --account <12-digit> [--alias s02-pilot] [--profile p] [--apply]
//
// Plan by default. With --apply it bundles the console Lambda (run `pnpm build` first),
// uploads it content-addressed to the Guard's private bucket, creates/updates the stack
// CreditGuardConsole-<alias>, and writes the console URL to the git-ignored private folder.
// Then redeploy the response stack (scripts/deploy-s02.mjs --apply) once so Cognito accepts
// the hosted URL as a sign-in callback; deploy-s02 picks the URL up automatically.
// The console is read-only: approvals go to the existing JWT-protected API Gateway route.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { buildConsoleTemplate } from './console-template.mjs';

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
if (!/^\d{12}$/.test(account)) {
  console.error('usage: node scripts/deploy-console.mjs --account <12-digit> [--alias a] [--profile p] [--apply]');
  process.exit(2);
}
const PRIV = resolve(alias === 's02-pilot' ? 'cdk.out/s02-private' : `cdk.out/private-${alias}`);
const STACK = `CreditGuardConsole-${alias}`;
const RESPONSE_STACK = `CreditGuardS02ResponseStack-${alias}`;
const bucket = `credit-guard-${alias}-${account}`;
const redact = (s) => String(s).replaceAll(account, '<acct>');

function aws(cmd, { allowFail = false } = {}) {
  try {
    const out = execFileSync('aws', [...cmd, '--region', REGION, '--output', 'json', ...(profile ? ['--profile', profile] : [])], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
    });
    return out.trim() ? JSON.parse(out) : {};
  } catch (err) {
    if (allowFail) return { __error: String(err.stderr ?? err.message) };
    throw new Error(redact(`aws ${cmd.slice(0, 2).join(' ')} failed: ${err.stderr ?? err.message}`));
  }
}
const t0 = Date.now();
async function step(label, fn) {
  process.stdout.write(`==> ${label} ... `);
  const s = Date.now();
  const r = await fn();
  console.log(`${((Date.now() - s) / 1000).toFixed(1)}s${r ? ` (${redact(r)})` : ''}`);
  return r;
}

// Deterministic ZIP (same format as deploy-s02's worker bundle).
function zipDirectory(dir) {
  const files = [];
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else files.push(p);
    }
  };
  walk(dir);
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const p of files) {
    const name = Buffer.from(relative(dir, p).split(sep).join('/'));
    const data = readFileSync(p);
    const comp = deflateRawSync(data, { level: 9 });
    const crc = crc32(data) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8); local.writeUInt16LE(0, 10); local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(comp.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(0x0314, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8); central.writeUInt16LE(8, 10); central.writeUInt16LE(0, 12); central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(comp.length, 20); central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28); central.writeUInt16LE(0, 30); central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34); central.writeUInt16LE(0, 36); central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, comp);
    centrals.push(central, name);
    offset += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

const need = (file) => {
  const p = resolve(PRIV, file);
  if (!existsSync(p)) throw new Error(`Missing ${p}: install the Guard first (setup-guard or deploy-s02 --apply)`);
  return JSON.parse(readFileSync(p, 'utf8'));
};
const outputs = need('response-outputs.json');
const bootstrap = need('bootstrap.json');
const targetResourceId = bootstrap.intent?.resourceId ?? bootstrap.controlState?.resourceId;
const userPoolId = String(outputs.OperatorIssuer ?? '').split('/').pop();

await step('Verify caller identity', () => {
  if (aws(['sts', 'get-caller-identity']).Account !== account) throw new Error('Caller account does not match --account');
  return 'account matches';
});
const status = aws(['cloudformation', 'describe-stacks', '--stack-name', STACK], { allowFail: true });
console.log(`    ${STACK}: ${status.__error ? 'ABSENT (will create)' : status.Stacks[0].StackStatus}`);
if (!flag('apply')) {
  console.log('\nPlan only. Re-run with --apply to bundle, upload and deploy the read-only hosted console.');
  process.exit(0);
}

await step('Bundle console Lambda', () => {
  execFileSync(process.execPath, ['scripts/bundle-console-lambda.mjs'], { stdio: ['ignore', 'ignore', 'inherit'] });
  return 'services/dashboard/dist/lambda-console';
});
const key = await step('Upload content-addressed bundle', () => {
  const zip = zipDirectory(resolve('services/dashboard/dist/lambda-console'));
  const k = `console-${createHash('sha256').update(zip).digest('hex')}.zip`;
  writeFileSync(join(PRIV, k), zip);
  aws(['s3api', 'put-object', '--bucket', bucket, '--key', k, '--body', join(PRIV, k)]);
  return k;
});
const templatePath = join(PRIV, 'console-template.json');
await step('Write read-only console template', () => {
  // FR-26 on the hosted console: hand it the response stack's billable resources (read-only use).
  const COST_TYPES = new Set(['AWS::Lambda::Function', 'AWS::StepFunctions::StateMachine', 'AWS::DynamoDB::Table', 'AWS::SNS::Topic', 'AWS::ApiGatewayV2::Api']);
  const stackResources = aws(['cloudformation', 'list-stack-resources', '--stack-name', RESPONSE_STACK], { allowFail: true });
  const guardCostResources = (stackResources.StackResourceSummaries ?? [])
    .filter((r) => COST_TYPES.has(r.ResourceType) && r.PhysicalResourceId)
    .map((r) => ({ LogicalResourceId: r.LogicalResourceId, PhysicalResourceId: r.PhysicalResourceId, ResourceType: r.ResourceType }));
  const t = buildConsoleTemplate({
    alias, accountId: account, region: REGION, tableName: outputs.ResponseTableName, userPoolId,
    issuer: outputs.OperatorIssuer, clientId: outputs.OperatorClientId, approvalApiUrl: outputs.ApprovalApiUrl,
    cognitoDomain: outputs.OperatorLoginDomainUrl, targetResourceId, codeBucket: bucket, codeKey: key,
    ...(guardCostResources.length > 0 ? { guardCostResources } : {}),
  });
  writeFileSync(templatePath, JSON.stringify(t, null, 2));
  return 'ok';
});
await step(`Create or update ${STACK}`, () => {
  const verb = status.__error ? 'create-stack' : 'update-stack';
  const r = aws(['cloudformation', verb, '--stack-name', STACK, '--template-body', `file://${templatePath}`,
    '--capabilities', 'CAPABILITY_IAM', '--tags', 'Key=Project,Value=CreditGuard', 'Key=Purpose,Value=Console'], { allowFail: true });
  if (r.__error) {
    if (r.__error.includes('No updates are to be performed')) return 'no changes';
    throw new Error(redact(r.__error));
  }
  aws(['cloudformation', 'wait', status.__error ? 'stack-create-complete' : 'stack-update-complete', '--stack-name', STACK]);
  return aws(['cloudformation', 'describe-stacks', '--stack-name', STACK]).Stacks[0].StackStatus;
});
const out = Object.fromEntries((aws(['cloudformation', 'describe-stacks', '--stack-name', STACK]).Stacks[0].Outputs ?? []).map((o) => [o.OutputKey, o.OutputValue]));
writeFileSync(join(PRIV, 'console-outputs.json'), JSON.stringify({ ConsoleUrl: out.ConsoleUrl, ConsoleFunctionName: out.ConsoleFunctionName }, null, 2));
console.log(`\nHosted console deployed in ${((Date.now() - t0) / 1000).toFixed(0)}s (URL written to the private folder, not printed).`);
console.log(`Next: node scripts/deploy-s02.mjs --account <id>${alias === 's02-pilot' ? '' : ` --alias ${alias}`} --apply  (adds the hosted URL to the Cognito callbacks)`);
