#!/usr/bin/env node
// One command: install Credit Guard into an AWS account and start watching its
// Lambda functions, in Ask mode with dry-run ON and mutations disarmed.
//
//   node scripts/setup-guard.mjs --account <12-digit> --operator-email <email> \
//        [--opt-in fn1,fn2] [--monitor fn1,fn2,...|all] [--target-function <primary>] \
//        [--alias <name>] [--profile p] [--monthly-budget <USD>] [--no-schedule] [--apply]
//
// Coverage limits (stated, not hidden): us-east-1 only; up to 20 x86 Lambda functions
// (opted-in first; arm64 is not priced yet); EC2 sweeps up to 20 instances per run.
//
// Discovery: every x86 Lambda in us-east-1 is monitored (up to 20), except the
// Guard's own functions. Functions tagged credit-guard:protected=true are kept
// as protected (never acted on). Only functions in --opt-in (or already tagged
// credit-guard:opt-in=true) may ever be capped, and only after a human approves.
//
// Without --apply it prints the discovery plan and changes nothing.
// With --apply it:
//   1. tags --opt-in functions with credit-guard:opt-in=true,
//   2. deploys the disarmed response stack (scripts/deploy-s02.mjs) with the
//      executor scoped to exactly the opted-in functions,
//   3. reads live facts per function: config, reserved concurrency, SQS trigger and
//      queue, 7-day CloudWatch usage (learned baseline), Free-plan state,
//   4. fetches live Lambda rates from the AWS Price List API,
//   5. invites the operator in Cognito (they set their own password and MFA),
//   6. writes the trusted bootstrap + FLEET registry (keeping existing actors),
//   7. turns on the 5-minute investigation schedule (detection is read-only; opt out
//      with --no-schedule). Remediation stays disarmed and needs MFA approval.
// It never arms mutations (see scripts/arm-s02.mjs) and never changes a workload.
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
const list = (v) => (v ?? '').split(',').map((x) => x.trim()).filter(Boolean);
const account = opt('account') ?? '';
const email = opt('operator-email');
const profile = opt('profile') ?? process.env.AWS_PROFILE;
const optIn = list(opt('opt-in'));
const optInEc2 = list(opt('opt-in-ec2'));
const withDemoWorkload = flag('with-demo-workload');
const DEMO_FN = 'credit-guard-s02-pilot-rehearsal';
for (const id of optInEc2) if (!/^i-[a-f0-9]{8,17}$/.test(id)) throw new Error(`--opt-in-ec2 ${id} is not an EC2 instance ID`);
const monitorArg = opt('monitor') ?? 'all';
const region = 'us-east-1';
const apply = flag('apply');
const MAX_TARGETS = 20;
if (!/^\d{12}$/.test(account)) {
  console.error('usage: node scripts/setup-guard.mjs --account <12-digit> --operator-email <email> [--opt-in fn1,fn2] [--monitor all|fn,...] [--target-function primary] [--alias a] [--profile p] [--monthly-budget USD] [--opt-in-ec2 i-a,i-b] [--with-demo-workload] [--no-ec2] [--no-schedule] [--apply]');
  process.exit(2);
}
const redact = (s) => String(s).replaceAll(account, '<acct>').replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '<email>');
const t0 = Date.now();
const log = (m) => console.log(`==> ${redact(m)}`);
const warn = (m) => console.log(`  ! ${redact(m)}`);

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

// 0. Identity and discovery (read-only).
const id = aws(['sts', 'get-caller-identity']);
if (id.Account !== account) throw new Error('Caller account does not match --account');
const all = (aws(['lambda', 'list-functions']).Functions ?? [])
  .filter((f) => !/^CreditGuardS02/i.test(f.FunctionName))
  .sort((a, b) => a.FunctionName.localeCompare(b.FunctionName));
const wanted = monitorArg === 'all' ? null : new Set(list(monitorArg));
const discovered = [];
for (const f of all) {
  if (wanted && !wanted.has(f.FunctionName) && !optIn.includes(f.FunctionName)) continue;
  const tags = aws(['lambda', 'list-tags', '--resource', f.FunctionArn], { allowFail: true }).Tags ?? {};
  const arch = f.Architectures?.[0] ?? 'x86_64';
  const protectedTag = tags['credit-guard:protected'] === 'true';
  const optedIn = !protectedTag && (optIn.includes(f.FunctionName) || tags['credit-guard:opt-in'] === 'true');
  discovered.push({ name: f.FunctionName, arn: f.FunctionArn, arch, protectedTag, optedIn, tagged: tags['credit-guard:opt-in'] === 'true' });
}
if (withDemoWorkload && !discovered.some((d) => d.name === DEMO_FN)) {
  // Credit Guard's own demo workload (Lambda + SQS) is created by deploy-s02 --with-workload.
  discovered.push({ name: DEMO_FN, arn: `arn:aws:lambda:${region}:${account}:function:${DEMO_FN}`, arch: 'x86_64', protectedTag: false, optedIn: true, tagged: false, pending: true });
}
for (const name of optIn) {
  if (!discovered.some((d) => d.name === name)) throw new Error(`--opt-in function ${name} not found (or is a Guard function)`);
}

// EC2 discovery (read-only): every non-terminated instance is watched; only opted-in ones are actionable.
const ec2Enabled = !flag('no-ec2');
const ec2Instances = ec2Enabled
  ? (aws(['ec2', 'describe-instances', '--filters', 'Name=instance-state-name,Values=pending,running,stopping,stopped'], { allowFail: true }).Reservations ?? [])
      .flatMap((r) => r.Instances ?? [])
      .map((i) => {
        const tags = Object.fromEntries((i.Tags ?? []).map((t) => [t.Key, t.Value]));
        return {
          id: i.InstanceId, type: i.InstanceType, state: i.State?.Name, name: tags.Name ?? '',
          protectedTag: String(tags['credit-guard:protected']).toLowerCase() === 'true',
          tagged: String(tags['credit-guard:opt-in']).toLowerCase() === 'true',
          managed: Boolean(tags['aws:autoscaling:groupName']) || i.InstanceLifecycle === 'spot',
        };
      })
  : [];
for (const id of optInEc2) {
  const found = ec2Instances.find((i) => i.id === id);
  if (!found) throw new Error(`--opt-in-ec2 ${id} not found in ${region}`);
  if (found.protectedTag) throw new Error(`--opt-in-ec2 ${id} carries credit-guard:protected=true; refusing to opt it in`);
}
const eligible = discovered.filter((d) => {
  if (d.arch !== 'x86_64') warn(`${d.name}: ${d.arch} is not priced yet; skipped`);
  return d.arch === 'x86_64';
});
// Opted-in targets first so they are never cut by the cap.
eligible.sort((a, b) => Number(b.optedIn) - Number(a.optedIn));
const targets = eligible.slice(0, MAX_TARGETS);
const skippedArch = discovered.length - eligible.length;
const skippedCap = Math.max(0, eligible.length - MAX_TARGETS);
if (skippedCap) warn(`${skippedCap} functions beyond the ${MAX_TARGETS}-target limit are not monitored`);
const coverageNote = `Lambda coverage: ${targets.length} monitored, ${skippedArch} skipped (arm64, not priced yet), ${skippedCap} over the ${MAX_TARGETS}-function cap`;
const primaryName = opt('target-function') ?? targets.find((t) => t.optedIn)?.name ?? targets[0]?.name;
if (!primaryName || !targets.some((t) => t.name === primaryName)) throw new Error('No monitorable Lambda function found: re-run with --with-demo-workload to install the Credit Guard demo Lambda as the first target');
const alias = opt('alias') ?? (primaryName === 'credit-guard-s02-pilot-rehearsal' ? 's02-pilot' : 'guard');
const PRIV = resolve(alias === 's02-pilot' ? 'cdk.out/s02-private' : `cdk.out/private-${alias}`);
mkdirSync(PRIV, { recursive: true });

log(`Account verified. Discovered ${all.length} Lambda functions; monitoring ${targets.length}:`);
for (const t of targets) {
  console.log(`    ${t.name.padEnd(48)} ${t.protectedTag ? 'PROTECTED (never acted on)' : t.optedIn ? 'OPT-IN (may be capped after approval)' : 'monitor + alert only'}${t.name === primaryName ? '  [primary]' : ''}`);
}
log(coverageNote);
if (ec2Enabled) {
  log(`Discovered ${ec2Instances.length} EC2 instances (each sweep checks up to 20 for forgotten/idle cost):`);
  for (const i of ec2Instances) {
    const optedIn = i.tagged || optInEc2.includes(i.id);
    console.log(`    ${(i.name || '(no Name tag)').slice(0, 30).padEnd(32)} ${String(i.type).padEnd(12)} ${String(i.state).padEnd(9)} ${i.protectedTag ? 'PROTECTED (never acted on)' : i.managed ? 'ASG/Spot member (alert only)' : optedIn ? 'OPT-IN (may be stopped after approval)' : 'monitor + alert only'}`);
  }
}
// Account mode (read-only): Free plans track credit runway; Paid accounts need a monthly budget.
const plan = aws(['freetier', 'get-account-plan-state'], { allowFail: true });
const freePlan = !plan.__error && plan.accountPlanType === 'FREE' && plan.accountPlanRemainingCredits?.unit === 'USD'
  ? { remainingCreditsUsd: String(plan.accountPlanRemainingCredits.amount), expiresAtUtc: new Date(plan.accountPlanExpirationDate).toISOString() }
  : null;
const budgetArg = opt('monthly-budget');
if (budgetArg !== undefined && !(/^\d+(\.\d+)?$/.test(budgetArg) && Number(budgetArg) > 0)) throw new Error('--monthly-budget must be a positive USD amount');
log(`Account plan: ${freePlan ? `Free (USD ${freePlan.remainingCreditsUsd} credits left)` : budgetArg ? `Paid (monthly budget USD ${budgetArg})` : 'Paid'}`);
if (!freePlan && !budgetArg) {
  console.error('This account is not on the Free plan (or the plan could not be read). Re-run with --monthly-budget <USD> so Credit Guard can track budget exposure.');
  process.exit(2);
}
if (!apply) {
  console.log('\nPlan only. Re-run with --apply to deploy the disarmed Guard, learn baselines, invite the operator and write trusted config.');
  process.exit(0);
}
if (!email) throw new Error('--operator-email is required with --apply');

// 1. Opt-in tags (the only change setup makes to a workload, and only on request).
for (const id of optInEc2.filter((x) => !ec2Instances.find((i) => i.id === x)?.tagged)) {
  aws(['ec2', 'create-tags', '--resources', id, '--tags', 'Key=credit-guard:opt-in,Value=true']);
  log(`Tagged EC2 ${id} credit-guard:opt-in=true`);
}
for (const t of targets.filter((x) => x.optedIn && !x.tagged && !x.pending)) {
  aws(['lambda', 'tag-resource', '--resource', t.arn, '--tags', 'credit-guard:opt-in=true']);
  log(`Tagged ${t.name} credit-guard:opt-in=true`);
}

// 2. Deploy the disarmed stack, executor scoped to exactly the opted-in functions.
const actionable = targets.filter((t) => t.optedIn).map((t) => t.name);
log(`Deploying the disarmed Credit Guard stack (actionable: ${actionable.join(', ') || 'none'})`);
node('scripts/deploy-s02.mjs', [
  '--account', account, '--alias', alias, '--target-function', primaryName, '--operator-email', email, '--apply',
  ...(actionable.length ? ['--actionable', actionable.join(',')] : []),
  ...(profile ? ['--profile', profile] : []), ...(flag('skip-build') ? ['--skip-build'] : []),
  ...(ec2Enabled ? [] : ['--no-ec2']),
  ...(opt('ec2-min-age-seconds') ? ['--ec2-min-age-seconds', opt('ec2-min-age-seconds')] : []),
  ...(targets.some((t) => t.pending) ? ['--with-workload'] : []),
]);
for (const t of targets.filter((x) => x.pending)) {
  aws(['lambda', 'tag-resource', '--resource', t.arn, '--tags', 'credit-guard:opt-in=true']);
  log(`Tagged demo workload ${t.name} credit-guard:opt-in=true`);
}
const outputs = JSON.parse(readFileSync(resolve(PRIV, 'response-outputs.json'), 'utf8'));

// 3. Live facts per target.

function gatherFacts(name) {
  const observedAtUtc = new Date().toISOString();
  const live = aws(['lambda', 'get-function-configuration', '--function-name', name]);
  const conc = aws(['lambda', 'get-function-concurrency', '--function-name', name]);
  const mappings = aws(['lambda', 'list-event-source-mappings', '--function-name', name]).EventSourceMappings ?? [];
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
      '--dimensions', `Name=FunctionName,Value=${name}`, '--start-time', new Date(Date.now() - hours * 3_600_000).toISOString(),
      '--end-time', observedAtUtc, '--period', '86400', '--statistics', 'Sum'], { allowFail: true });
    // No datapoints over a complete read means no usage; a failed read stays unknown.
    return r.__error ? null : (r.Datapoints ?? []).reduce((acc, d) => acc + d.Sum, 0);
  };
  return {
    account, region, observedAtUtc,
    configuration: live,
    reservedConcurrency: conc.ReservedConcurrentExecutions ?? null,
    queue,
    eventSourceTypes: mappings.map((m) => String(m.EventSourceArn).split(':')[2]),
    baselineWindow: { hours, invocations: sumMetric('Invocations'), durationMs: sumMetric('Duration') },
    freePlan,
  };
}

// 4. Live Lambda rates (x86, first tier) from the Price List API.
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

// 5. Operator invite and trusted actor.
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

// 6. Trusted bootstrap + fleet, preserving existing actors.
log('Learning baselines and writing trusted configuration (Ask mode, dry-run ON)');
const { buildSetupBootstrapDocument } = await import('../services/response/dist/index.js');
const bootstrapPath = resolve(PRIV, 'bootstrap.json');
const existingActors = existsSync(bootstrapPath) ? (JSON.parse(readFileSync(bootstrapPath, 'utf8')).actors ?? []) : [];
const common = {
  accountAlias: alias,
  tableName: outputs.ResponseTableName,
  priceCatalog,
  monthlyBudgetUsd: opt('monthly-budget') ? Number(opt('monthly-budget')) : null,
  existingActors,
  updatedBy: 'setup-guard',
};
const protectionOf = (t) => (t.protectedTag ? 'protected' : t.optedIn ? 'opted-in' : 'unmanaged');
const primary = targets.find((t) => t.name === primaryName);
const doc = buildSetupBootstrapDocument(gatherFacts(primaryName), { ...common, newActor, protectionStatus: protectionOf(primary) });
const fleetTargets = [];
const summary = [{ name: primaryName, protection: protectionOf(primary), baselinePerHour: doc.intent.baseline.expectedRequestsPerHour }];
for (const t of targets.filter((x) => x.name !== primaryName)) {
  try {
    const d = buildSetupBootstrapDocument(gatherFacts(t.name), { ...common, protectionStatus: protectionOf(t) });
    fleetTargets.push({ intent: d.intent, controlState: d.controlState });
    summary.push({ name: t.name, protection: protectionOf(t), baselinePerHour: d.intent.baseline.expectedRequestsPerHour });
  } catch (err) {
    warn(`${t.name}: not monitored (${err instanceof Error ? err.message : err})`);
  }
}
const fullDoc = { ...doc, fleetTargets };
writeFileSync(bootstrapPath, JSON.stringify(fullDoc, null, 2) + '\n');
writeFileSync(resolve(PRIV, 'setup-fleet.json'), JSON.stringify(summary, null, 2));
node('services/response/dist/bootstrap-cli.js', ['--config', bootstrapPath, '--dry-run']);
node('services/response/dist/bootstrap-cli.js', ['--config', bootstrapPath]);
node('services/response/dist/bootstrap-cli.js', ['--config', bootstrapPath, '--verify-only']);

// 7. Schedule: on by default. Detection only reads; every write still needs arming + MFA approval.
if (flag('no-schedule')) {
  log('Scheduled investigation left OFF (--no-schedule); enable later with: aws events enable-rule --name credit-guard-scheduled-investigator-' + alias);
} else {
  aws(['events', 'enable-rule', '--name', `credit-guard-scheduled-investigator-${alias}`]);
  log('Scheduled investigation ON (every 5 minutes, read-only). Mutations stay disarmed.');
}

writeFileSync(resolve(PRIV, 'setup-run.json'), JSON.stringify({ atUtc: new Date().toISOString(), totalMs: Date.now() - t0, targets: summary.length }, null, 2));
console.log(`\nCredit Guard is installed and watching ${summary.length} Lambda function(s) in Ask mode with dry-run ON (${((Date.now() - t0) / 1000).toFixed(0)} s):`);
for (const s of summary) console.log(`    ${s.name.padEnd(48)} ${s.protection.padEnd(10)} baseline ${s.baselinePerHour} req/h`);
console.log(`\nNext:\n  1. Confirm the SNS subscription email (incident alerts) and open the Cognito invite email.\n  2. Start the console: node scripts/start-live-dashboard.mjs${alias === 's02-pilot' ? '' : ` --alias ${alias}`}${profile ? ` --profile ${profile}` : ''}\n  3. Open http://localhost:4174, sign in, set your password and TOTP MFA.\nMutations stay disarmed until you run scripts/arm-s02.mjs; the schedule is ${flag('enable-schedule') ? 'ON (every 5 minutes)' : 'OFF (re-run with --enable-schedule)'}.`);
