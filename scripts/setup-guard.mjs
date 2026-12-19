#!/usr/bin/env node
// One command: install Credit Guard into an AWS account and start guarding one
// Lambda function, in Ask mode with dry-run ON and mutations disarmed.
//
//   node scripts/setup-guard.mjs --account <12-digit> --target-function <name> \
//        --operator-email <email> [--alias <name>] [--profile p] \
//        [--monthly-budget <USD>] [--enable-schedule] [--apply]
//
// Without --apply it checks identity and the target and prints the plan.
// With --apply it:
//   1. deploys the disarmed response stack for the target (scripts/deploy-s02.mjs),
//   2. reads live facts: function config, reserved concurrency, SQS trigger and
//      queue, 7-day CloudWatch usage (learned baseline), Free-plan state,
//   3. fetches live Lambda rates from the AWS Price List API,
//   4. invites the operator in Cognito (they set their own password and MFA),
//      adds approver + undo groups and registers them as a trusted actor,
//   5. writes the trusted bootstrap (keeping existing actors) and verifies it,
//   6. optionally enables the 5-minute investigation schedule.
// It never arms mutations (see scripts/arm-s02.mjs) and never modifies the target.
// Identifiers are written only to git-ignored cdk.out/ folders.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const args = process.argv.slice(2);
const flag = (n) => args.includes(`--${n}`);
const opt = (n) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const account = opt('account') ?? '';
const target = opt('target-function') ?? '';
const email = opt('operator-email');
const profile = opt('profile') ?? process.env.AWS_PROFILE;
const alias = opt('alias') ?? (target === 'credit-guard-s02-pilot-rehearsal' ? 's02-pilot' : 'guard');
const region = 'us-east-1';
const apply = flag('apply');
if (!/^\d{12}$/.test(account) || !target) {
  console.error('usage: node scripts/setup-guard.mjs --account <12-digit> --target-function <name> --operator-email <email> [--alias a] [--profile p] [--monthly-budget USD] [--enable-schedule] [--apply]');
  process.exit(2);
}
const PRIV = resolve(alias === 's02-pilot' ? 'cdk.out/s02-private' : `cdk.out/private-${alias}`);
mkdirSync(PRIV, { recursive: true });
const redact = (s) => String(s).replaceAll(account, '<acct>').replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '<email>');
const t0 = Date.now();
const log = (m) => console.log(`==> ${redact(m)}`);

function aws(cmd, { allowFail = false } = {}) {
  try {
    const out = execFileSync('aws', [...cmd, '--region', region, '--output', 'json', ...(profile ? ['--profile', profile] : [])], {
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
function node(script, argv, env = {}) {
  execFileSync(process.execPath, [script, ...argv], {
    stdio: 'inherit',
    env: { ...process.env, ...env, ...(profile ? { AWS_PROFILE: profile } : {}), AWS_REGION: region },
  });
}

// 0. Identity and target checks (read-only).
const id = aws(['sts', 'get-caller-identity']);
if (id.Account !== account) throw new Error('Caller account does not match --account');
const cfg = aws(['lambda', 'get-function-configuration', '--function-name', target], { allowFail: true });
if (cfg.__error) throw new Error(`Target Lambda ${target} not found in ${region}`);
log(`Account verified; target ${target} is ${cfg.State}, ${cfg.MemorySize} MB, ${cfg.Architectures?.[0]}`);
if (!apply) {
  console.log('\nPlan only. Re-run with --apply to deploy the disarmed Guard, learn the baseline, invite the operator and write trusted config.');
  process.exit(0);
}
if (!email) throw new Error('--operator-email is required with --apply');

// 1. Deploy the disarmed stack.
log('Deploying the disarmed Credit Guard stack');
node('scripts/deploy-s02.mjs', [
  '--account', account, '--alias', alias, '--target-function', target, '--operator-email', email, '--apply',
  ...(profile ? ['--profile', profile] : []), ...(flag('skip-build') ? ['--skip-build'] : []),
]);
const outputs = JSON.parse(readFileSync(resolve(PRIV, 'response-outputs.json'), 'utf8'));

// 2. Live facts.
log('Reading live facts about the target');
const observedAtUtc = new Date().toISOString();
const live = aws(['lambda', 'get-function-configuration', '--function-name', target]);
const conc = aws(['lambda', 'get-function-concurrency', '--function-name', target]);
const mappings = aws(['lambda', 'list-event-source-mappings', '--function-name', target]).EventSourceMappings ?? [];
const sqsMapping = mappings.find((m) => String(m.EventSourceArn).startsWith('arn:aws:sqs:'));
let queue = null;
if (sqsMapping) {
  const queueName = sqsMapping.EventSourceArn.split(':').pop();
  const queueUrl = aws(['sqs', 'get-queue-url', '--queue-name', queueName]).QueueUrl;
  const attrs = aws(['sqs', 'get-queue-attributes', '--queue-url', queueUrl, '--attribute-names',
    'ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible']).Attributes;
  const visible = Number(attrs.ApproximateNumberOfMessages);
  const inFlight = Number(attrs.ApproximateNumberOfMessagesNotVisible);
  let oldestAgeSeconds = null;
  if (visible + inFlight > 0) {
    const age = aws(['cloudwatch', 'get-metric-statistics', '--namespace', 'AWS/SQS', '--metric-name', 'ApproximateAgeOfOldestMessage',
      '--dimensions', `Name=QueueName,Value=${queueName}`, '--start-time', new Date(Date.now() - 600_000).toISOString(),
      '--end-time', observedAtUtc, '--period', '60', '--statistics', 'Maximum']).Datapoints ?? [];
    const latest = age.sort((a, b) => Date.parse(b.Timestamp) - Date.parse(a.Timestamp))[0];
    oldestAgeSeconds = latest ? latest.Maximum : null;
  }
  queue = { queueName, visible, inFlight, oldestAgeSeconds, observedAtUtc };
}
const hours = 168;
const sumMetric = (metric) => {
  const r = aws(['cloudwatch', 'get-metric-statistics', '--namespace', 'AWS/Lambda', '--metric-name', metric,
    '--dimensions', `Name=FunctionName,Value=${target}`, '--start-time', new Date(Date.now() - hours * 3_600_000).toISOString(),
    '--end-time', observedAtUtc, '--period', '86400', '--statistics', 'Sum'], { allowFail: true });
  // No datapoints over a complete read means no usage; a failed read stays unknown.
  return r.__error ? null : (r.Datapoints ?? []).reduce((acc, d) => acc + d.Sum, 0);
};
const plan = aws(['freetier', 'get-account-plan-state'], { allowFail: true });
const freePlan = !plan.__error && plan.accountPlanType === 'FREE' && plan.accountPlanRemainingCredits?.unit === 'USD'
  ? { remainingCreditsUsd: String(plan.accountPlanRemainingCredits.amount), expiresAtUtc: new Date(plan.accountPlanExpirationDate).toISOString() }
  : null;
const facts = {
  account, region, observedAtUtc,
  configuration: live,
  reservedConcurrency: conc.ReservedConcurrentExecutions ?? null,
  queue,
  eventSourceTypes: mappings.map((m) => String(m.EventSourceArn).split(':')[2]),
  baselineWindow: { hours, invocations: sumMetric('Invocations'), durationMs: sumMetric('Duration') },
  freePlan,
};
writeFileSync(resolve(PRIV, 'setup-facts.json'), JSON.stringify(facts, null, 2));
log(`Baseline over ${hours} h: ${facts.baselineWindow.invocations} invocations; trigger ${queue ? 'SQS ' + queue.queueName : 'other'}; plan ${freePlan ? 'Free' : 'Paid/unknown'}`);

// 3. Live Lambda rates (x86, first tier) from the Price List API.
log('Fetching live Lambda rates');
for (const usage of ['Request', 'Lambda-GB-Second']) {
  const r = aws(['pricing', 'get-products', '--service-code', 'AWSLambda', '--filters',
    'Type=TERM_MATCH,Field=regionCode,Value=us-east-1', `Type=TERM_MATCH,Field=usagetype,Value=${usage}`], { allowFail: true });
  if (r.__error) {
    if (!existsSync(resolve(PRIV, `pricing-${usage}.json`))) throw new Error(`Price List API unavailable for ${usage}`);
    log(`Price List API unavailable for ${usage}; reusing the last private snapshot`);
  } else {
    writeFileSync(resolve(PRIV, `pricing-${usage}.json`), JSON.stringify(r));
  }
}
node('scripts/prepare-s02-live-rates.mjs', [], { CREDIT_GUARD_PRIVATE_DIR: PRIV });
const priceCatalog = JSON.parse(readFileSync(resolve(PRIV, 'lambda-price-catalog.json'), 'utf8'));

// 4. Operator invite and trusted actor.
log('Inviting the operator in Cognito');
const pool = outputs.OperatorUserPoolId;
let user = aws(['cognito-idp', 'admin-get-user', '--user-pool-id', pool, '--username', email], { allowFail: true });
if (user.__error) {
  aws(['cognito-idp', 'admin-create-user', '--user-pool-id', pool, '--username', email, '--user-attributes',
    `Name=email,Value=${email}`, 'Name=email_verified,Value=true', '--desired-delivery-mediums', 'EMAIL']);
  user = aws(['cognito-idp', 'admin-get-user', '--user-pool-id', pool, '--username', email]);
  log('Invite sent: the operator sets their own password and TOTP MFA at first sign-in');
} else {
  log(`Operator already exists (${user.UserStatus}); no new invite sent`);
}
for (const group of ['credit-guard:approver', 'credit-guard:undo-operator']) {
  aws(['cognito-idp', 'admin-add-user-to-group', '--user-pool-id', pool, '--username', email, '--group-name', group]);
}
const sub = (user.UserAttributes ?? []).find((a) => a.Name === 'sub')?.Value;
if (!sub) throw new Error('Operator subject not found');
const now = Date.now();
const newActor = {
  actorId: sub, actorType: 'human-operator', accountAlias: alias, expectedAwsAccountId: account,
  roles: ['credit-guard:approver', 'credit-guard:undo-operator'],
  authenticatedAtUtc: new Date(now).toISOString(), sessionExpiresAtUtc: new Date(now + 36 * 3_600_000).toISOString(),
  mfaVerified: true,
};

// 5. Trusted bootstrap, preserving existing actors.
log('Writing trusted configuration (Ask mode, dry-run ON)');
const { buildSetupBootstrapDocument } = await import('../services/response/dist/index.js');
const bootstrapPath = resolve(PRIV, 'bootstrap.json');
const existingActors = existsSync(bootstrapPath) ? (JSON.parse(readFileSync(bootstrapPath, 'utf8')).actors ?? []) : [];
const doc = buildSetupBootstrapDocument(facts, {
  accountAlias: alias,
  tableName: outputs.ResponseTableName,
  priceCatalog,
  monthlyBudgetUsd: opt('monthly-budget') ? Number(opt('monthly-budget')) : null,
  existingActors,
  newActor,
  updatedBy: 'setup-guard',
});
writeFileSync(bootstrapPath, JSON.stringify(doc, null, 2) + '\n');
node('services/response/dist/bootstrap-cli.js', ['--config', bootstrapPath, '--dry-run']);
node('services/response/dist/bootstrap-cli.js', ['--config', bootstrapPath]);
node('services/response/dist/bootstrap-cli.js', ['--config', bootstrapPath, '--verify-only']);

// 6. Optional schedule.
if (flag('enable-schedule')) {
  aws(['events', 'enable-rule', '--name', `credit-guard-scheduled-investigator-${alias}`]);
  log('Scheduled investigation enabled (every 5 minutes)');
}

writeFileSync(resolve(PRIV, 'setup-run.json'), JSON.stringify({ atUtc: new Date().toISOString(), totalMs: Date.now() - t0 }, null, 2));
console.log(`\nCredit Guard is installed and watching ${target} in Ask mode with dry-run ON (${((Date.now() - t0) / 1000).toFixed(0)} s).`);
console.log(`Sign in: ${outputs.OperatorLoginDomainUrl ?? 'see stack outputs'}. Mutations stay disarmed until you run scripts/arm-s02.mjs.`);
