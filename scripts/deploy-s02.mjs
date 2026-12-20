#!/usr/bin/env node
// FR-01: one-command deploy of the Credit Guard S02 pilot into an AWS account
// without a general-purpose CDK bootstrap.
//
//   node scripts/deploy-s02.mjs --account <12-digit> [--profile p] [--operator-email e]
//        [--with-workload] [--skip-build] [--apply]
//
// Without --apply it only reads (identity, stack, bucket, stage, subscription)
// and prints the plan. With --apply it: builds, synthesizes the response stack
// for the pilot target, publishes a content-addressed worker ZIP to a private
// bucket, creates or updates the DISARMED stack (mutations off, schedule
// disabled), creates the untagged $default API stage and the operator email
// subscription when missing, then runs the read-only bootstrap readiness check.
// It never arms mutations or applies bootstrap config. A schedule that was enabled
// (or --enable-schedule) is re-enabled after the bootstrap reads back ready.
// Identifiers are written only to ignored cdk.out/s02-private.

import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';

const args = process.argv.slice(2);
const flag = (n) => args.includes(`--${n}`);
const opt = (n) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const ALIAS = opt('alias') ?? 's02-pilot';
const REGION = 'us-east-1';
const TARGET = opt('target-function') ?? 'credit-guard-s02-pilot-rehearsal';
const PILOT = TARGET === 'credit-guard-s02-pilot-rehearsal';
// Opted-in functions the executor may cap (exact names; always includes TARGET).
const ACTIONABLE = [...new Set([TARGET, ...(opt('actionable') ?? '').split(',').map((n) => n.trim()).filter(Boolean)])].join(',');
const RESPONSE_STACK = `CreditGuardS02ResponseStack-${ALIAS}`;
const WORKLOAD_STACK = 'CreditGuardS02PilotWorkload';
// Private, git-ignored working files; the pilot keeps its historical folder.
const PRIV = resolve(ALIAS === 's02-pilot' ? 'cdk.out/s02-private' : `cdk.out/private-${ALIAS}`);
if (!/^[a-z0-9-]{3,32}$/.test(ALIAS)) throw new Error('--alias must be 3-32 lowercase letters, digits or hyphens');
const account = opt('account') ?? '';
const profile = opt('profile') ?? process.env.AWS_PROFILE;
const apply = flag('apply');
// EC2 forgotten-instance detection + opted-in Stop/Start (owner decision Dec 20). On by default.
const EC2 = flag('no-ec2') ? 'false' : 'true';
const EC2_MIN_AGE = opt('ec2-min-age-seconds') ?? '';
if (EC2_MIN_AGE && !(/^\d+$/.test(EC2_MIN_AGE) && Number(EC2_MIN_AGE) >= 900)) throw new Error('--ec2-min-age-seconds must be an integer >= 900');
if (!/^\d{12}$/.test(account)) {
  console.error('usage: node scripts/deploy-s02.mjs --account <12-digit> [--profile p] [--operator-email e] [--with-workload] [--skip-build] [--no-ec2] [--ec2-min-age-seconds N] [--apply]');
  process.exit(2);
}
const redact = (s) => String(s).replaceAll(account, '<acct>').replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '<email>');
const timings = [];
const t0 = Date.now();
async function step(name, fn) {
  const s = Date.now();
  process.stdout.write(`==> ${name} ... `);
  const result = await fn();
  const ms = Date.now() - s;
  timings.push({ step: name, ms });
  console.log(`${(ms / 1000).toFixed(1)}s${result ? ` (${redact(result)})` : ''}`);
  return result;
}

function aws(cmd, { allowFail = false } = {}) {
  const full = [...cmd, '--region', REGION, '--output', 'json', ...(profile ? ['--profile', profile] : [])];
  try {
    const out = execFileSync('aws', full, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return out.trim() ? JSON.parse(out) : {};
  } catch (err) {
    if (allowFail) return { __error: String(err.stderr ?? err.message) };
    throw new Error(redact(`aws ${cmd.slice(0, 2).join(' ')} failed: ${err.stderr ?? err.message}`));
  }
}
function run(file, argv, env = {}) {
  const win = process.platform === 'win32';
  // On Windows pnpm is a .cmd shim and needs a shell; quote arguments with spaces.
  const quoted = win ? argv.map((a) => (/[\s"]/.test(a) ? `"${a.replaceAll('"', '\\"')}"` : a)) : argv;
  execFileSync(file, quoted, { stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, ...env }, shell: win });
}

// Deterministic ZIP (stored timestamps fixed to 1980-01-01, sorted entries).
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

function stackStatus(name) {
  const r = aws(['cloudformation', 'describe-stacks', '--stack-name', name], { allowFail: true });
  return r.__error ? 'ABSENT' : r.Stacks[0].StackStatus;
}
function outputs(name) {
  const r = aws(['cloudformation', 'describe-stacks', '--stack-name', name]);
  return Object.fromEntries((r.Stacks[0].Outputs ?? []).map((o) => [o.OutputKey, o.OutputValue]));
}
function deployTemplate(name, templatePath, tags) {
  const status = stackStatus(name);
  const verb = status === 'ABSENT' ? 'create-stack' : 'update-stack';
  const body = readFileSync(templatePath);
  let templateArg = ['--template-body', `file://${templatePath}`];
  if (body.length > 51200) {
    // Inline bodies are limited to 51,200 bytes: stage larger templates in the private Guard
    // bucket, content-addressed, and let CloudFormation read them with the caller's credentials.
    const digest = createHash('sha256').update(body).digest('hex');
    const key = `templates/${name}-${digest}.json`;
    aws(['s3api', 'put-object', '--bucket', bucket, '--key', key, '--body', templatePath, '--content-type', 'application/json']);
    templateArg = ['--template-url', `https://${bucket}.s3.${REGION}.amazonaws.com/${key}`];
  }
  const r = aws(['cloudformation', verb, '--stack-name', name, ...templateArg,
    '--capabilities', 'CAPABILITY_IAM', '--tags', ...tags], { allowFail: true });
  if (r.__error) {
    if (r.__error.includes('No updates are to be performed')) return 'no changes';
    throw new Error(redact(r.__error));
  }
  aws(['cloudformation', 'wait', status === 'ABSENT' ? 'stack-create-complete' : 'stack-update-complete', '--stack-name', name]);
  return stackStatus(name);
}

const bucket = `credit-guard-${ALIAS}-${account}`;
const tags = ['Key=Project,Value=CreditGuard', 'Key=Purpose,Value=Pilot'];
mkdirSync(PRIV, { recursive: true });

await step('Verify caller identity', () => {
  const id = aws(['sts', 'get-caller-identity']);
  if (id.Account !== account) throw new Error('Caller account does not match --account');
  return 'account matches';
});

// Production installs keep their investigation schedule across redeploys: the template
// always ships the rule DISABLED, and the rule is re-enabled afterwards only if it was
// enabled before (or --enable-schedule) and the trusted bootstrap reads back ready.
const SCHEDULE_RULE = `credit-guard-scheduled-investigator-${ALIAS}`;
const scheduleWasEnabled = (() => {
  const r = aws(['events', 'describe-rule', '--name', SCHEDULE_RULE], { allowFail: true });
  return !r.__error && r.State === 'ENABLED';
})();
const plan = await step('Read current state', () => {
  const bucketState = aws(['s3api', 'head-bucket', '--bucket', bucket], { allowFail: true }).__error ? 'absent' : 'present';
  const target = aws(['lambda', 'get-function-configuration', '--function-name', TARGET], { allowFail: true });
  if (target.__error && !(PILOT && flag('with-workload'))) throw new Error(`Target Lambda ${TARGET} not found in this account/region`);
  return `target=${target.__error ? 'absent' : target.State} response=${stackStatus(RESPONSE_STACK)} bucket=${bucketState} schedule=${scheduleWasEnabled ? 'enabled' : 'disabled'}`;
});

if (!apply) {
  console.log('\nPlan only (no writes). Re-run with --apply to deploy the DISARMED pilot. Current state:', redact(plan));
  process.exit(0);
}

if (flag('with-workload')) {
  if (!PILOT) throw new Error('--with-workload only deploys the bundled rehearsal Lambda');
  await step(`Deploy workload stack ${WORKLOAD_STACK}`, () => deployTemplate(WORKLOAD_STACK, resolve('infra/s02-pilot-workload.json'), tags));
}
if (PILOT && stackStatus(WORKLOAD_STACK) === 'ABSENT') throw new Error('Pilot workload stack is absent: run with --with-workload');

if (!flag('skip-build')) await step('Build workspace and worker bundle', () => run('pnpm', ['build']));

const operatorEmail = opt('operator-email') ?? (() => {
  if (stackStatus(RESPONSE_STACK) === 'ABSENT') throw new Error('--operator-email is required for a first deploy');
  const topic = outputs(RESPONSE_STACK).OperatorNotificationTopicArn;
  const subs = aws(['sns', 'list-subscriptions-by-topic', '--topic-arn', topic]).Subscriptions ?? [];
  const email = subs.find((s) => s.Protocol === 'email')?.Endpoint;
  if (!email) throw new Error('--operator-email is required (no existing email subscription)');
  return email;
})();

// A hosted operator console (scripts/deploy-console.mjs) adds its https origin to the Cognito
// callback list; keep it on every redeploy so sign-in there keeps working.
const consoleOutputsPath = join(PRIV, 'console-outputs.json');
const CONSOLE_URLS = existsSync(consoleOutputsPath)
  ? [JSON.parse(readFileSync(consoleOutputsPath, 'utf8')).ConsoleUrl].filter((u) => typeof u === 'string' && /^https:\/\/[a-z0-9.-]+\/$/.test(u)).join(',')
  : '';

const synthDir = mkdtempSync(join(tmpdir(), 'cg-synth-'));
await step('Synthesize disarmed response stack', () =>
  run('pnpm', ['dlx', 'aws-cdk@2.1151.0', 'synth', '--app', 'node infra/dist/s02-deploy-app.js', '-o', synthDir, '-q',
    '-c', `accountAlias=${ALIAS}`, '-c', `expectedAwsAccountId=${account}`, '-c', `region=${REGION}`,
    '-c', `targetFunctionName=${TARGET}`, '-c', 'bedrockModelId=amazon.nova-micro-v1:0',
    // Alert-email links open the hosted console when one is deployed, else the local console.
    '-c', `operatorEmail=${operatorEmail}`, '-c', `dashboardBaseUrl=${CONSOLE_URLS.split(',')[0] || 'http://localhost:4174/'}`,
    '-c', 'investigationScheduleEnabled=false'], { CREDIT_GUARD_MANAGED_LOGIN_ENABLED: 'true', CREDIT_GUARD_ACTIONABLE_FUNCTION_NAMES: ACTIONABLE,
      ...(CONSOLE_URLS ? { CREDIT_GUARD_CONSOLE_URLS: CONSOLE_URLS } : {}),
      CREDIT_GUARD_EC2_RESPONSE_ENABLED: EC2, ...(EC2_MIN_AGE ? { CREDIT_GUARD_EC2_MIN_RUNNING_AGE_SECONDS: EC2_MIN_AGE } : {}) }));

const key = await step('Package content-addressed worker bundle', () => {
  const assets = readdirSync(synthDir).filter((d) => d.startsWith('asset.'));
  if (assets.length !== 1) throw new Error(`Expected one worker asset, found ${assets.length}`);
  const zip = zipDirectory(join(synthDir, assets[0]));
  const k = `workers-${createHash('sha256').update(zip).digest('hex')}.zip`;
  writeFileSync(join(PRIV, k), zip);
  return k;
});

await step('Publish bundle to private bucket', () => {
  if (aws(['s3api', 'head-bucket', '--bucket', bucket], { allowFail: true }).__error) {
    aws(['s3api', 'create-bucket', '--bucket', bucket]);
    aws(['s3api', 'put-public-access-block', '--bucket', bucket, '--public-access-block-configuration',
      'BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true']);
    aws(['s3api', 'put-bucket-tagging', '--bucket', bucket, '--tagging', 'TagSet=[{Key=Project,Value=CreditGuard},{Key=Purpose,Value=Pilot}]']);
  }
  aws(['s3api', 'put-object', '--bucket', bucket, '--key', key, '--body', join(PRIV, key)]);
  return 'uploaded';
});

await step('Prepare and validate disarmed template', () => {
  rmSync(join(PRIV, 'assembly'), { recursive: true, force: true });
  cpSync(synthDir, join(PRIV, 'assembly'), { recursive: true });
  rmSync(synthDir, { recursive: true, force: true });
  run('node', ['scripts/prepare-s02-stack-template.mjs'], {
    CREDIT_GUARD_EXPECTED_ACCOUNT_ID: account, CREDIT_GUARD_S02_ASSET_KEY: key,
    CREDIT_GUARD_ACCOUNT_ALIAS: ALIAS, CREDIT_GUARD_TARGET_FUNCTION_NAME: TARGET,
    CREDIT_GUARD_ACTIONABLE_FUNCTION_NAMES: ACTIONABLE,
    CREDIT_GUARD_PRIVATE_DIR: PRIV,
    CREDIT_GUARD_S02_MANUAL_STAGE: 'true', CREDIT_GUARD_S02_MANUAL_SUBSCRIPTION: 'true',
  });
  return 'mutations off, schedule disabled';
});

await step(`Create or update ${RESPONSE_STACK}`, () => deployTemplate(RESPONSE_STACK, join(PRIV, 'response-template.json'), tags));

const out = outputs(RESPONSE_STACK);
writeFileSync(join(PRIV, 'response-outputs.json'), JSON.stringify(out, null, 2));
writeFileSync(join(PRIV, 'response-resources.json'), JSON.stringify(
  aws(['cloudformation', 'describe-stack-resources', '--stack-name', RESPONSE_STACK]).StackResources, null, 2));

await step('Ensure $default API stage', () => {
  const apiId = (aws(['cloudformation', 'describe-stack-resources', '--stack-name', RESPONSE_STACK]).StackResources ?? [])
    .find((r) => r.ResourceType === 'AWS::ApiGatewayV2::Api')?.PhysicalResourceId;
  if (!apiId) throw new Error('Approval HTTP API not found in stack');
  const stages = aws(['apigatewayv2', 'get-stages', '--api-id', apiId]).Items ?? [];
  if (stages.some((s) => s.StageName === '$default')) return 'present';
  aws(['apigatewayv2', 'create-stage', '--api-id', apiId, '--stage-name', '$default', '--auto-deploy']);
  return 'created';
});

await step('Ensure operator email subscription', () => {
  const topic = out.OperatorNotificationTopicArn;
  const subs = aws(['sns', 'list-subscriptions-by-topic', '--topic-arn', topic]).Subscriptions ?? [];
  const existing = subs.find((s) => s.Protocol === 'email' && s.Endpoint === operatorEmail);
  if (existing) return existing.SubscriptionArn === 'PendingConfirmation' ? 'pending confirmation' : 'confirmed';
  aws(['sns', 'subscribe', '--topic-arn', topic, '--protocol', 'email', '--notification-endpoint', operatorEmail]);
  return 'created: confirm the email link';
});

let bootstrapReady = false;
if (existsSync(join(PRIV, 'bootstrap.json'))) {
  await step('Bootstrap readiness (read-only)', () => {
    try {
      run('node', ['services/response/dist/bootstrap-cli.js', '--config', join(PRIV, 'bootstrap.json'), '--verify-only'],
        profile ? { AWS_PROFILE: profile, AWS_REGION: REGION } : { AWS_REGION: REGION });
      bootstrapReady = true;
      return 'ready';
    } catch {
      return 'not ready: run prepare-s02-live-config.mjs then bootstrap:s02';
    }
  });
}
let scheduleOn = false;
if (scheduleWasEnabled || flag('enable-schedule')) {
  await step('Restore 5-minute investigation schedule', () => {
    if (!bootstrapReady) return 'left disabled: trusted bootstrap is not ready';
    aws(['events', 'enable-rule', '--name', SCHEDULE_RULE]);
    scheduleOn = true;
    return 'enabled';
  });
}

const totalMs = Date.now() - t0;
writeFileSync(join(PRIV, 'deploy-run.json'), JSON.stringify({ atUtc: new Date().toISOString(), totalMs, timings }, null, 2));
console.log(`\nDisarmed S02 pilot deployed in ${(totalMs / 1000).toFixed(0)}s. Mutations remain off; schedule ${scheduleOn ? 'enabled (every 5 minutes)' : 'disabled'}.`);
console.log('Next: apply trusted bootstrap (docs/planning/s02-live-pilot-runbook.md section 4) and sign in to the live dashboard.');
