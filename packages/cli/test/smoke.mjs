import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
const cli = resolve(process.argv[2], 'cli.mjs');
const home = mkdtempSync(resolve(here,'../dist/isolated test '));
writeFileSync(join(home, 'offline-test'), '');
const call = (args, status = 0, extra = {}) => {
  const r = spawnSync(process.execPath, [cli,...args.split(' ')], {
    cwd: home, env: { ...process.env, CG_TEST_HOME:home, ...extra,
      NODE_OPTIONS:'--require "' + join(here,'mock-aws.cjs').replaceAll('\\','/') + '"' },
    encoding:'utf8', maxBuffer: 16 * 1024 * 1024,
  });
  const result = (r.stdout + r.stderr).split('\n').filter(l=>l.length < 600).join('\n');
  assert.equal(r.status, status, result.slice(0,2500));
  return result;
};
const apply = ' --apply --confirm 111122223333';
test('installed CLI works outside a checkout with no build tool or AWS connection', () => {
  assert.match(call('--help'), /setup/);
  assert.match(call('iam --account 111122223333 --with-demo-workload --out policies'), /CreditGuard-guard-Boundary/);
  assert.ok(existsSync(join(home,'policies','CreditGuard-guard-Deploy.json')));
  assert.match(call('iam --account 123',1), /12 digits/);
  // One command creates the deployer; root is accepted only here.
  assert.match(call('iam --with-demo-workload' + apply,0,{CG_ROOT:'true'}), /Next: npx --yes @pushkar06\/credit-guard@next setup --profile credit-guard-guard --scoped-iam --with-demo-workload/);
  assert.deepEqual(readFileSync(join(home,'configured'),'utf8').trim().split('\n').map(l=>l.split(' ')[0]), Array(3).fill('credit-guard-guard'));
  assert.match(call('iam --with-demo-workload' + apply,1,{CG_ROOT:'true'}), /already exists/);
  assert.match(call('iam --remove' + apply,0,{CG_ROOT:'true'}), /Deleted user credit-guard-deployer-guard/);
  // The iam step wrote only IAM resources; reset the log so later read-only checks stay strict.
  assert.deepEqual([...new Set(readFileSync(join(home,'calls'),'utf8').trim().split('\n').map(c=>c.split(' ')[0]))].sort(), ['iam','sts']);
  writeFileSync(join(home,'calls'), '');
  assert.match(call('demo arm',1), /Unknown command/);
  assert.match(call('status --minutes 5',1), /only for demo/);
  assert.match(call('setup --alias s02-pilot',1), /reserved/);
  assert.match(call('status',1,{CG_ROOT:'true'}), /non-root/);
  assert.match(call('discover --apply',1), /Read-only/);
  assert.match(call('setup --apply --confirm 000000000000',1), /active AWS account/);
  assert.match(call('discover',1,{CG_PAID:'true'}), /monthly-budget/);
  assert.match(call('discover --monthly-budget 20',0,{CG_PAID:'true'}), /Paid/);
  assert.match(call('setup --email test@example.org'), /Preview only/);
  assert.match(call('setup --email test@example.org' + apply,1,{CG_PILOT:'1'}), /existing live pilot/);
  assert.doesNotMatch(readFileSync(join(home,'calls'),'utf8'), /create-|update-|put-|enable-|delete-/);
  assert.match(call('setup --email test@example.org' + apply), /Dashboard: https:\/\/mock/);
  const privateDir = join(home,'.credit-guard','111122223333','us-east-1','guard','cdk.out','private-guard');
  const template = JSON.parse(readFileSync(join(privateDir,'response-template.json')));
  assert.match(JSON.stringify(template), /mock.lambda-url.us-east-1.on.aws/);
  const workers = Object.values(template.Resources).filter(r=>r.Type==='AWS::Lambda::Function');
  const handlers = ['initCallback','approvalEndpoint','retryOutboxDelivery','scheduledInvestigator',
    'consumeAndLock','executeCap','recoverAmbiguous','verifyFollowUp','executeUndo'];
  // The console routes writes via the authenticated approval endpoint.
  const approval = workers.find(w=>w.Properties.Handler==='index.approvalEndpointHandler');
  if (approval.Properties.Environment.Variables.CREDIT_GUARD_OPERATOR_WRITE_FUNCTION) {
    handlers.push('operatorWrite');
  }
  assert.deepEqual(workers.map(w=>w.Properties.Handler).sort(), handlers.map(h=>'index.'+h+'Handler').sort());
  for (const w of workers) assert.equal(w.Properties.Environment.Variables.CREDIT_GUARD_MUTATIONS_ENABLED, 'false');
  assert.ok(existsSync(join(privateDir,'bootstrap.json')));
  assert.match(call('status'), /ENABLED/);
  assert.match(call('dashboard'), /https:\/\/mock/);
  assert.match(call('setup --email test@example.org' + apply,1), /Existing installation/);
  assert.match(call('upgrade' + apply), /Dashboard:/);
  assert.match(call('uninstall' + apply,1,{CG_OTHER:'true'}), /Unexpected bucket/);
  assert.match(call('uninstall' + apply), /Removed AWS/);
  assert.match(call('status'), /absent/);
  assert.match(call('setup --email test@example.org --with-demo-workload --no-schedule --monthly-budget 20' + apply,0,{CG_PAID:'1'}), /schedule: DISABLED/);
  assert.match(call('uninstall' + apply), /Removed AWS/);
  assert.match(call('setup --scoped-iam --with-demo-workload --email test@example.org' + apply), /Dashboard:/);
  const verifyRoles = file => {
    const resources = Object.values(JSON.parse(readFileSync(join(privateDir,file))).Resources);
    const roles = resources.filter(r=>r.Type==='AWS::IAM::Role');
    assert.ok(roles.length);
    for (const {Properties:p} of roles) {
      assert.equal(p.PermissionsBoundary,'arn:aws:iam::111122223333:policy/CreditGuard-guard-Boundary');
      assert.equal(p.Path,'/credit-guard/guard/');
    }
    return resources;
  };
  verifyRoles('bounded-workload.json');
  verifyRoles('console-template.json');
  const bounded = verifyRoles('response-template.json');
  assert.ok(bounded.some(r=>r.Type==='AWS::ApiGatewayV2::Stage'));
  assert.equal(bounded.find(r=>r.Type==='AWS::Cognito::UserPool').Properties.UserPoolTags.CreditGuardInstall,'guard');
  assert.equal(bounded.filter(r=>r.Type==='AWS::Lambda::Function' && r.Properties.FunctionName.startsWith('CreditGuardS02-guard_')).length,10);
  // demo commands: no repository, only the two writing workers and the demo queue.
  assert.match(call('demo status'), /credit-guard-s02-pilot-rehearsal[^]*lambda=false/);
  assert.match(call('demo status --apply',1), /Read-only/);
  assert.match(call('demo live --minutes 61' + apply,1), /1 to 60/);
  assert.match(call('demo live --minutes 15'), /Preview only/);
  assert.match(call('demo live --minutes 15' + apply), /ARMED \(read back\)/);
  assert.match(call('demo status'), /lambda=true/);
  assert.match(call('demo burst --batches 1' + apply,0,{CG_DEMO:'1'}), /Sent 10 messages/);
  assert.match(call('demo safe'), /DISARMED and dry-run ON/);
  assert.match(call('demo status'), /lambda=false[^]*lambda=false/);
  assert.match(call('upgrade' + apply), /Dashboard:/);
  verifyRoles('response-template.json');
  assert.match(call('uninstall' + apply), /Removed AWS/);
});
