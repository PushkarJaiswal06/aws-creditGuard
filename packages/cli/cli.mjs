#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, mkdtempSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { generate, scope, provision } from './iam.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const version = JSON.parse(readFileSync(join(root, 'package.json'))).version;
const region = 'us-east-1';
const help = [
  'Credit Guard ' + version + ' | ' + region,
  'credit-guard setup | discover | status | dashboard | upgrade | uninstall',
  'credit-guard iam --apply --profile ROOT_OR_ADMIN [--with-demo-workload]   create the deployer user + local profile credit-guard-<alias>',
  'credit-guard iam --remove --profile ROOT_OR_ADMIN                         delete that user, its keys and policies (after uninstall)',
  'credit-guard iam --account 12_DIGITS [--with-demo-workload] [--out DIR]   only write the three policy files',
  'credit-guard demo status | burst [--batches 6] | live [--minutes 30] [--ec2] | safe',
  '  --scoped-iam         setup under the generated boundary (writes only to credit-guard:opt-in=true resources)',
  '  --profile NAME       AWS CLI v2 profile (defaults to AWS_PROFILE or default)',
  '  --alias NAME         installation name (default guard)',
  '  --email ADDRESS      Cognito operator and SNS delivery address for setup',
  '  --monthly-budget USD required for Paid accounts or unknown plan',
  '  --with-demo-workload create the dedicated Lambda + queue on setup',
  '  --no-ec2             skip EC2 detection during setup',
  '  --no-schedule        leave the five-minute investigation schedule off',
  '  --apply              request changes in a non-interactive terminal',
  '  --confirm ACCOUNT    non-interactive confirmation of the exact AWS account',
  'Discovery, status and dashboard are read-only. Interactive changes require confirmation.',
  'Upgrade refreshes workers and console from this release using the original target list.',
  'Uninstall removes CLI-owned stacks, including incident history and any CLI demo workload.',
].join('\n');
const string = { type: 'string' }, bool = { type: 'boolean' };
function check(ok, message) { if (!ok) throw Error(message); }
function read(path) { return JSON.parse(readFileSync(path, 'utf8')); }
function save(path, data) {
  const temp = path + '.' + process.pid;
  writeFileSync(temp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
  renameSync(temp, path);
}
function dashboardUrl(stack) {
  const url = stack?.Outputs?.find(o => o.OutputKey === 'ConsoleUrl')?.OutputValue;
  check(/^https:\/\/[a-z0-9]+\.lambda-url\.us-east-1\.on\.aws\/$/.test(url), 'No valid hosted console URL found.');
  return url;
}
let rl;
const interactive = process.stdin.isTTY && process.stdout.isTTY;
async function prompt(message) {
  check(interactive, 'Missing required input. See --help.');
  rl ??= createInterface({ input: process.stdin, output: process.stdout });
  return (await rl.question(message)).trim();
}
async function main() {
  const { positionals, values: opt } = parseArgs({
    allowPositionals: true, options: {
      profile: string, alias: string, email: string, 'monthly-budget': string,
      'no-schedule': bool, 'no-ec2': bool, 'with-demo-workload': bool,
      apply: bool, confirm: string, help: bool, version: bool, account: string, out: string, 'scoped-iam': bool,
      remove: bool, minutes: string, batches: string, ec2: bool,
    },
  });
  const [cmd] = positionals;
  if (opt.version) return console.log(version);
  if (!cmd || opt.help || cmd === 'help') return console.log(help);
  if (cmd === 'iam' && !opt.apply && !opt.remove) {
    check(positionals.length === 1 && Object.keys(opt).every(k => ['alias','account','out','with-demo-workload'].includes(k)), 'iam only generates local files. Use --account, --alias, --out and --with-demo-workload.');
    const alias = opt.alias ?? 'guard';
    scope(opt.account, alias);
    return generate(opt.account,alias,!!opt['with-demo-workload'],opt.out ?? join(homedir(),'.credit-guard','iam',alias));
  }
  check(!('account' in opt || 'out' in opt) && (!opt['scoped-iam'] || cmd === 'setup'), 'Use --account and --out only with iam, and --scoped-iam only with setup.');
  const sub = positionals[1];
  check((cmd === 'demo' ? positionals.length === 2 && ['status','burst','live','safe'].includes(sub) : positionals.length === 1)
    && ['setup','discover','status','dashboard','upgrade','uninstall','iam','demo'].includes(cmd), 'Unknown command. See --help.');
  check(cmd === 'iam' || !opt.remove, '--remove is only for iam.');
  check(cmd === 'demo' || !['minutes','batches','ec2'].some(k => k in opt), '--minutes, --batches and --ec2 are only for demo.');
  const installing = cmd === 'setup' || cmd === 'discover';
  const readOnly = ['discover','status','dashboard'].includes(cmd) || (cmd === 'demo' && sub === 'status');
  check(!readOnly || (!opt.apply && !opt.confirm), 'Read-only command does not accept --apply or --confirm.');
  check(installing || !['email','monthly-budget','no-ec2','no-schedule',...(cmd === 'iam' ? [] : ['with-demo-workload'])].some(k => k in opt), 'Install options require setup or discover.');
  const alias = opt.alias ?? 'guard';
  check(/^[a-z][a-z0-9-]{2,31}$/.test(alias) && alias !== 's02-pilot', 'Choose a 3–32 character lowercase alias. The live pilot alias is reserved.');
  const env = { ...process.env, AWS_PAGER: '', AWS_REGION: region, AWS_DEFAULT_REGION: region };
  for (const key of Object.keys(env)) {
    if (/^(CREDIT_GUARD_|CDK_|AWS_ENDPOINT_URL|AWS_ACCESS_KEY_ID$|AWS_SECRET_ACCESS_KEY$|AWS_SESSION_TOKEN$)/i.test(key)) delete env[key];
  }
  let profile = opt.profile ?? env.AWS_PROFILE ?? 'default';
  if (cmd === 'setup' && interactive && !opt.profile) {
    const names = execFileSync('aws', ['configure','list-profiles'], { env, encoding: 'utf8' }).trim();
    console.log('Available AWS profiles:\n' + names);
    profile = await prompt('AWS profile [' + profile + ']: ') || profile;
  }
  check(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/.test(profile), 'Invalid AWS profile.');
  env.AWS_PROFILE = profile;
  function aws(args, absent) {
    try {
      const out = execFileSync('aws', [...args, '--profile', profile, '--region', region, '--output', 'json'],
        { env, encoding: 'utf8', stdio: ['ignore','pipe','pipe'], maxBuffer: 16 * 1024 * 1024 });
      return out.trim() ? JSON.parse(out) : {};
    } catch (err) {
      if (absent && absent.test(String(err.stderr))) return null;
      if (err.code === 'ENOENT') throw Error('Install AWS CLI v2 and add aws to PATH.');
      const reason = String(err.stderr).match(/\(([\w.]+)\)/)?.[1] ?? 'check your profile, session and permissions';
      throw Error(args.slice(0, 2).join(' ') + ' failed: ' + reason);
    }
  }
  const { Account: account, Arn: arn } = aws(['sts','get-caller-identity']);
  check(/^\d{12}$/.test(account) && arn?.split(':')[4] === account, 'Could not verify the AWS account for this profile.');
  if (cmd === 'iam') {
    // The only command that accepts root: it creates the non-root deployer once.
    const demo = !!opt['with-demo-workload'];
    scope(account, alias);
    console.log('Credit Guard IAM • ' + alias + ' • account ending ' + account.slice(-4) + (arn.endsWith(':root') ? ' • root sign-in (allowed only for this step)' : ''));
    console.log(opt.remove
      ? 'Remove user credit-guard-deployer-' + alias + ', its access keys and policies CreditGuard-' + alias + '-{Boundary,Deploy,Services}. Run uninstall first.'
      : 'Create policies CreditGuard-' + alias + '-{Boundary,Deploy,Services}, user credit-guard-deployer-' + alias
        + ' with Deploy and Services attached, and one access key saved only to local AWS profile credit-guard-' + alias + '.');
    if (!await authorize(opt.remove ? 'remove' : 'create')) return;
    const configure = async (name, key) => {
      for (const [k, v] of [['aws_access_key_id', key.AccessKeyId], ['aws_secret_access_key', key.SecretAccessKey], ['region', region]])
        execFileSync('aws', ['configure', 'set', k, v, '--profile', name], { env, stdio: ['ignore', 'ignore', 'pipe'] });
      // New IAM keys take a few seconds to become usable everywhere.
      for (let i = 0; i < 24; i++) {
        try {
          const who = JSON.parse(execFileSync('aws', ['sts', 'get-caller-identity', '--profile', name, '--output', 'json'], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
          if (who.Arn?.endsWith(':user/credit-guard-deployer-' + alias)) return;
        } catch {}
        await sleep(5000);
      }
      throw Error('The new access key did not become active within 2 minutes. Retry setup shortly.');
    };
    const done = await provision({ aws, configure, account, alias, demo, remove: !!opt.remove });
    if (!opt.remove) console.log('Next: npx --yes @pushkar06/credit-guard@next setup --profile ' + done.profile + ' --scoped-iam' + (demo ? ' --with-demo-workload' : '') + (alias === 'guard' ? '' : ' --alias ' + alias));
    return;
  }
  check(!arn.endsWith(':root'), 'Use an authenticated, non-root deployment profile. Create one with: npx --yes @pushkar06/credit-guard@next iam --apply --with-demo-workload --profile <root-or-admin-profile>');
  if (opt.confirm) check(opt.confirm === account && opt.apply, 'Expected --apply and --confirm with the active AWS account.');
  console.log('Credit Guard • ' + alias + ' • ' + region + ' • account ending ' + account.slice(-4));
  const base = join(homedir(), '.credit-guard', account, region);
  const cwd = join(base, alias);
  const priv = join(cwd, 'cdk.out', 'private-' + alias);
  const receipt = join(cwd, 'install.json');
  const response = 'CreditGuardS02ResponseStack-' + alias;
  const consoleName = 'CreditGuardConsole-' + alias;
  const workload = 'CreditGuardS02PilotWorkload';
  const bucket = 'credit-guard-' + alias + '-' + account;
  const stack = name => aws(['cloudformation','describe-stacks','--stack-name',name], /ValidationError.*does not exist/i)?.Stacks[0];
  const schedule = () => aws(['events','describe-rule','--name','credit-guard-scheduled-investigator-' + alias]).State;
  if (cmd === 'dashboard') return console.log(dashboardUrl(stack(consoleName)));
  if (cmd === 'status') {
    const backend = stack(response), consoleStack = stack(consoleName);
    console.log('Response:', backend?.StackStatus ?? 'absent', 'Console:', consoleStack?.StackStatus ?? 'absent');
    if (backend) console.log('Five-minute schedule:', schedule());
    if (consoleStack) console.log(dashboardUrl(consoleStack));
    return;
  }
  process.umask(0o077);
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  const common = ['--account',account,'--alias',alias,'--profile',profile];
  function run(script, args, dir = cwd) {
    try {
      execFileSync(process.execPath, [join(root, script), ...args], { env, cwd: dir, stdio: ['ignore','inherit','inherit'] });
    } catch {
      throw Error(script + ' failed. Check the output above. Inspect status before retrying.');
    }
  }
  async function authorize(verb) {
    if (opt.apply && opt.confirm === account) return true;
    if (!interactive) {
      check(!opt.apply, 'Non-interactive changes require --confirm ACCOUNT.');
      console.log('Preview only. Use --apply --confirm ACCOUNT to proceed.');
      return false;
    }
    return await prompt('Type ' + verb + ' ' + account.slice(-4) + ' to confirm, or Enter to cancel: ') === verb + ' ' + account.slice(-4);
  }
  const setup = [...common, '--skip-build'];
  if (cmd === 'demo') return demoCommand(sub);
  // demo status | burst | live | safe: no repository needed. Every action still needs an
  // MFA approval in the console; Cedar and live tag checks still run before each write.
  async function demoCommand(sub) {
    const state = existsSync(receipt) ? read(receipt) : null;
    check(state?.account === account && state.alias === alias && state.phase === 'ready', 'No ready CLI installation on this computer for this account and alias.');
    const resources = read(join(priv, 'response-resources.json'));
    const writers = resources.filter(r => r.ResourceType === 'AWS::Lambda::Function' && /^(ExecuteCapWorker|ExecuteUndoWorker)/.test(r.LogicalResourceId));
    check(writers.length === 2, 'Expected exactly two writing workers in the saved stack resources.');
    const load = () => writers.map(w => ({ name: w.PhysicalResourceId, logical: w.LogicalResourceId,
      env: aws(['lambda','get-function-configuration','--function-name',w.PhysicalResourceId]).Environment?.Variables ?? {} }));
    let workers = load();
    const show = () => { for (const s of workers) console.log('  ' + s.logical.replace(/[A-F0-9]{8}$/, '').padEnd(20) + ' lambda=' + s.env.CREDIT_GUARD_MUTATIONS_ENABLED
      + ' ec2=' + (s.env.CREDIT_GUARD_EC2_ARMED ?? 'n/a') + ' armedUntil=' + s.env.CREDIT_GUARD_MUTATIONS_ARMED_UNTIL_UTC); };
    const allowed = [...new Set(workers.map(s => s.env.CREDIT_GUARD_ALLOWED_MUTATION_ARN))];
    check(allowed.length === 1 && allowed[0], 'Writing workers disagree on the allowed Lambda target.');
    const targets = allowed[0].split(',').map(a => a.split(':').pop());
    console.log('Lambda targets an approved Pause may change: ' + targets.join(', '));
    show();
    const bootstrap = join(priv, 'bootstrap.json');
    if (sub === 'status') return;
    if (sub === 'burst') {
      check(state.demo, 'demo burst needs an install made with --with-demo-workload.');
      const batches = Number(opt.batches ?? 6);
      check(Number.isInteger(batches) && batches >= 1 && batches <= 10, '--batches must be 1-10 (10 messages each).');
      const queueArn = (aws(['lambda','list-event-source-mappings','--function-name','credit-guard-s02-pilot-rehearsal']).EventSourceMappings ?? [])
        .map(m => m.EventSourceArn).find(a => typeof a === 'string' && a.startsWith('arn:aws:sqs:' + region + ':' + account + ':'));
      check(queueArn, 'The demo function has no SQS trigger.');
      console.log('Send ' + batches * 10 + ' messages to the demo queue only, about 50 s apart in batches of 10.');
      if (!await authorize('send')) return;
      const url = aws(['sqs','get-queue-url','--queue-name',queueArn.split(':').pop()]).QueueUrl;
      let sent = 0;
      for (let b = 1; b <= batches; b++) {
        const entries = Array.from({ length: 10 }, (_, i) => ({ Id: 'm' + b + '-' + i, MessageBody: 'credit-guard-demo-' + Date.now() + '-' + b + '-' + i }));
        sent += (aws(['sqs','send-message-batch','--queue-url',url,'--entries',JSON.stringify(entries)]).Successful ?? []).length;
        console.log('  batch ' + b + '/' + batches + ' sent (' + new Date().toISOString().slice(11, 19) + ' UTC)');
        if (b < batches) await sleep(50_000);
      }
      return console.log('Sent ' + sent + ' messages. Expect the incident email and console proposal in about 4-10 minutes.');
    }
    const write = async next => {
      for (const s of workers) {
        aws(['lambda','update-function-configuration','--function-name',s.name,'--environment',JSON.stringify({ Variables: { ...s.env, ...next } })]);
        aws(['lambda','wait','function-updated-v2','--function-name',s.name]);
      }
      workers = load();
    };
    if (sub === 'live') {
      const minutes = Number(opt.minutes ?? 30);
      check(Number.isInteger(minutes) && minutes >= 1 && minutes <= 60, '--minutes must be a whole number from 1 to 60.');
      if (opt.ec2) check(workers.every(s => s.env.CREDIT_GUARD_EC2_ENABLED === 'true'), 'EC2 response is not deployed in this install.');
      console.log('Turn dry-run OFF and arm ' + targets.join(', ') + (opt.ec2 ? ' plus opted-in EC2 instances' : '') + ' for ' + minutes
        + ' minutes. Each action still needs your MFA approval in the console.');
      if (!await authorize('arm')) return;
      run('services/response/dist/bootstrap-cli.js', ['--config', bootstrap, '--set-dry-run', 'off']);
      const now = new Date(), iso = d => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
      await write({ CREDIT_GUARD_MUTATIONS_ENABLED: 'true', ...(opt.ec2 ? { CREDIT_GUARD_EC2_ARMED: 'true' } : {}),
        CREDIT_GUARD_MUTATIONS_ARMED_AT_UTC: iso(now), CREDIT_GUARD_MUTATIONS_ARMED_UNTIL_UTC: iso(new Date(now.getTime() + minutes * 60_000)) });
      check(workers.every(s => s.env.CREDIT_GUARD_MUTATIONS_ENABLED === 'true'), 'Arming read-back failed. Run: credit-guard demo safe');
      console.log('ARMED (read back). Approve the proposal in the console, check the result, then Undo. Finish with: credit-guard demo safe');
      return show();
    }
    // safe: always allowed without confirmation, because it only makes the install safer.
    await write({ CREDIT_GUARD_MUTATIONS_ENABLED: 'false',
      ...(workers.some(s => s.env.CREDIT_GUARD_EC2_ARMED !== undefined) ? { CREDIT_GUARD_EC2_ARMED: 'false' } : {}),
      CREDIT_GUARD_MUTATIONS_ARMED_AT_UTC: '1970-01-01T00:00:00Z', CREDIT_GUARD_MUTATIONS_ARMED_UNTIL_UTC: '1970-01-01T00:00:00Z' });
    check(workers.every(s => s.env.CREDIT_GUARD_MUTATIONS_ENABLED === 'false' && s.env.CREDIT_GUARD_EC2_ARMED !== 'true'), 'Disarm read-back failed. Check the writing workers now.');
    run('services/response/dist/bootstrap-cli.js', ['--config', bootstrap, '--set-dry-run', 'on']);
    console.log('DISARMED and dry-run ON (read back).');
    show();
  }
  if (installing) {
    for (const flag of ['no-schedule','no-ec2','with-demo-workload']) if (opt[flag]) setup.push('--' + flag);
    let budget = opt['monthly-budget'];
    if (!budget && cmd === 'setup' && interactive) {
      let plan;
      try { plan = aws(['freetier','get-account-plan-state']); } catch { console.log('Could not read Free plan status.'); }
      if (plan?.accountPlanType !== 'FREE') budget = await prompt('Monthly budget in USD (Paid or unknown plan): ');
    }
    if (budget !== undefined) {
      check(/^\d+(\.\d+)?$/.test(budget) && Number.isFinite(+budget) && +budget > 0, 'Enter a positive monthly budget in USD.');
      setup.push('--monthly-budget',budget);
    }
    if (opt['with-demo-workload']) setup.push('--target-function','credit-guard-s02-pilot-rehearsal');
    run('scripts/setup-guard.mjs', setup);
    if (cmd === 'discover') return;
  }
  const state = existsSync(receipt) ? read(receipt) : null;
  const scoped = installing ? !!opt['scoped-iam'] : state?.scoped === true;
  if (scoped) {
    scope(account,alias);
    env.CREDIT_GUARD_SCOPED_IAM = 'true';
    console.log('Scoped IAM: the role boundary allows Lambda concurrency and EC2 Stop/Start only on credit-guard:opt-in=true resources, never protected ones.');
  }
  const demo = installing ? Boolean(opt['with-demo-workload']) : state?.demo;
  const names = [consoleName, response, ...(demo ? [workload] : [])];
  const stacks = names.map(stack);
  if (installing) {
    check(!state && !stacks.some(Boolean), 'Existing installation or stack detected. Use status or upgrade. Never overwrite another installation.');
    check(!stack('CreditGuardS02ResponseStack-s02-pilot'), 'An existing live pilot was detected. Use a separate AWS account.');
    check(!aws(['s3api','head-bucket','--bucket',bucket], /404|NoSuchBucket/), 'Installation bucket already exists. Choose another alias.');
    if (!interactive && !opt.apply) return console.log('Preview only. Pass --email, --apply and --confirm ACCOUNT to install.');
    const email = opt.email ?? await prompt('Operator email for Cognito and SNS: ');
    check(/^[A-Za-z0-9][\w.+-]*@[a-z0-9.-]+\.[a-z]{2,}$/i.test(email), 'Invalid operator email.');
    setup.push('--operator-email', email);
    console.log('Creates IAM roles, response stack, private assets, hosted HTTPS console, MFA invitation and SNS subscription.'
      + (demo ? ' Includes dedicated demo queue and function.' : '') + ' AWS charges may apply. Ask mode, remediation disarmed.');
    if (!await authorize('install')) return;
    writeFileSync(receipt, JSON.stringify({ account, alias, demo, scoped, ids: {}, phase: 'setup' }), {mode:0o600,flag:'wx'});
    run('scripts/setup-guard.mjs', [...setup, '--apply']);
  } else {
    check(state?.account === account && state.alias === alias, 'No matching CLI installation record on this computer.');
    for (const [i, current] of stacks.entries()) {
      if (current) check(state.ids[names[i]] === current.StackId, 'Stack identity changed or incomplete setup. Inspect it manually before making changes.');
    }
    if (cmd === 'uninstall') {
      check(state.ids[response], 'Incomplete installation. Review AWS resources manually.');
      console.log('Remove ' + names.join(', ') + ', including the incident table and CLI deployment artifacts. This cannot be undone.');
      if (!await authorize('remove')) return;
      const objects = aws(['s3api','list-objects-v2','--bucket',bucket,'--expected-bucket-owner',account], /NoSuchBucket/);
      const keys = (objects?.Contents ?? []).map(o => o.Key);
      check(keys.every(k => /^(?:workers-|console-)[a-f0-9]{64}\.zip$|^templates\/[\w-]+-[a-f0-9]{64}\.json$/.test(k)), 'Unexpected bucket contents. Refusing removal.');
      for (const [i, current] of stacks.entries()) {
        if (!current) continue;
        aws(['cloudformation','delete-stack','--stack-name',current.StackId]);
        aws(['cloudformation','wait','stack-delete-complete','--stack-name',current.StackId]);
      }
      if (objects) {
        for (const key of keys) aws(['s3api','delete-object','--bucket',bucket,'--key',key,'--expected-bucket-owner',account]);
        aws(['s3api','delete-bucket','--bucket',bucket,'--expected-bucket-owner',account]);
      }
      const archive = mkdtempSync(join(base, '.removed-'));
      renameSync(cwd, join(archive, alias));
      return console.log('Removed AWS deployment. Private local records retained in the archived installation directory.');
    }
    check(stacks[1] && (!demo || stacks[2]), 'Missing managed response or workload stack. Inspect status first.');
    console.log('Refresh console and disarmed workers using saved targets. Run outside a live response window.');
    if (!await authorize('upgrade')) return;
  }
  const current = read(receipt);
  function remember(name) {
    const live = stack(name);
    check(live?.StackId && ['CREATE_COMPLETE','UPDATE_COMPLETE'].includes(live.StackStatus), 'Stack not ready: ' + name);
    current.ids[name] = live.StackId;
    save(receipt, current);
    return live;
  }
  remember(response);
  if (demo) remember(workload);
  const saved = read(join(priv, 'cli-targets.json'));
  const safeTarget = name => typeof name === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/.test(name)
    && !/^(CreditGuardS02|credit-guard-console-)/i.test(name);
  check(safeTarget(saved.primaryName) && Array.isArray(saved.actionable) && saved.actionable.every(safeTarget)
    && typeof saved.ec2Enabled === 'boolean', 'Invalid saved deployment scope.');
  run('scripts/deploy-console.mjs', [...common, '--apply']);
  const url = dashboardUrl(remember(consoleName));
  check(read(join(priv, 'console-outputs.json')).ConsoleUrl === url, 'Hosted URL mismatch.');
  // Re-synthesize using the saved primary and exact allow-list, never pilot defaults.
  run('scripts/deploy-s02.mjs', [...common,'--apply','--skip-build','--target-function',saved.primaryName,
    ...(saved.actionable.length ? ['--actionable',saved.actionable.join(',')] : []),
    ...(saved.ec2Enabled ? [] : ['--no-ec2'])]);
  run('services/response/dist/bootstrap-cli.js', ['--config',join(priv, 'bootstrap.json'),'--verify-only']);
  current.phase = 'ready';
  current.version = version;
  save(receipt, current);
  const ruleState = schedule();
  console.log('Investigation schedule:', ruleState);
  if (installing) check(ruleState === (opt['no-schedule'] ? 'DISABLED' : 'ENABLED'), 'Unexpected investigation schedule. Check status before using the console.');
  console.log('Confirm the SNS email, open your Cognito invitation and set up MFA.\nDashboard:', url);
}
try { await main(); }
catch (err) { console.error('Credit Guard:', err.message); process.exitCode = 1; }
finally { rl?.close(); }
