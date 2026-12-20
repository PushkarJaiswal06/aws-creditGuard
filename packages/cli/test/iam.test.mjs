import test from 'node:test';
import assert from 'node:assert/strict';
import { policies, restrictTemplate } from '../iam.mjs';

const account = '111122223333';
const docs = policies(account, 'guard', true);
const runtime = docs['CreditGuard-guard-Boundary'].Statement;
const install = ['Deploy','Services'].flatMap(k => docs['CreditGuard-guard-'+k].Statement);

test('deny ARN injection, reserved pilot aliases and oversized policies', () => {
  for (const alias of ['s02-pilot','*','guard/*','Aaa','abcdefghijklmnop'])
    assert.throws(() => policies(account, alias, true));
  assert.throws(() => policies('*','guard',true));
  for (const demo of [false,true]) {
    const set = Object.values(policies(account, 'abcdefghijkl', demo));
    assert.equal(set.length, 3);
    for (const doc of set) assert.ok(JSON.stringify(doc).length <= 6144);
    assert.equal(JSON.stringify(set).includes('credit-guard-s02-pilot-rehearsal'), demo);
  }
});

test('role grants are bounded, service restricted and cannot edit users or managed policies', () => {
  for (const st of install.filter(s => s.Action.some(a => a.startsWith('iam:')))) {
    assert.equal(st.Resource, 'arn:aws:iam::'+account+':role/credit-guard/guard/*');
    const eq = st.Condition.StringEquals;
    if (st.Action.includes('iam:PassRole')) {
      assert.deepEqual(eq['iam:PassedToService'], ['lambda.amazonaws.com','states.amazonaws.com','states.us-east-1.amazonaws.com']);
      continue;
    }
    assert.equal(eq['aws:CalledViaLast'], 'cloudformation.amazonaws.com');
    if (st.Action.some(a => /^iam:(CreateRole|PutRolePolicy|AttachRolePolicy)$/.test(a)))
      assert.equal(eq['iam:PermissionsBoundary'], 'arn:aws:iam::'+account+':policy/CreditGuard-guard-Boundary');
  }
  for (const st of [...runtime,...install]) {
    for (const a of st.Action) assert.doesNotMatch(a, /\*|^iam:.*(User|PermissionsBoundary|PolicyVersion)|^iam:CreatePolicy/);
  }
  // Owner rule (Dec 20): workload writes only on credit-guard:opt-in=true, never protected, never the Guard.
  for (const action of ['ec2:StopInstances','ec2:StartInstances','lambda:PutFunctionConcurrency','lambda:DeleteFunctionConcurrency']) {
    const allows = runtime.filter(s => s.Effect === 'Allow' && s.Action.includes(action));
    assert.equal(allows.length, 1);
    assert.deepEqual(allows[0].Condition, { StringEquals: { 'aws:ResourceTag/credit-guard:opt-in': 'true' } });
    assert.ok(runtime.some(s => s.Effect === 'Deny' && s.Action.includes(action) && s.Resource === '*'
      && s.Condition?.StringEquals?.['aws:ResourceTag/credit-guard:protected'] === 'true'));
    assert.ok(!install.some(s => s.Action.includes(action)));
  }
  const guardDeny = runtime.find(s => s.Effect === 'Deny' && Array.isArray(s.Resource));
  assert.deepEqual(guardDeny.Action, ['lambda:PutFunctionConcurrency','lambda:DeleteFunctionConcurrency']);
  assert.ok(guardDeny.Resource.every(r => /function:(CreditGuardS02-guard_\*|credit-guard-console-guard)$/.test(r)));
  assert.equal(guardDeny.Condition, undefined);
});

test('demo commands may only arm the two writing workers and feed the demo queue', () => {
  const update = install.filter(s => s.Action.includes('lambda:UpdateFunctionConfiguration') && !s.Condition);
  assert.equal(update.length, 1);
  assert.deepEqual(update[0].Resource, ['executeCap','executeUndo'].map(h => 'arn:aws:lambda:us-east-1:'+account+':function:CreditGuardS02-guard_'+h));
  const send = install.filter(s => s.Action.some(a => a.startsWith('sqs:Send')));
  assert.deepEqual(send.map(s => s.Resource), ['arn:aws:sqs:us-east-1:'+account+':credit-guard-s02-pilot-rehearsal']);
  const noDemo = ['Deploy','Services'].flatMap(k => policies(account, 'guard', false)['CreditGuard-guard-'+k].Statement);
  assert.ok(!noDemo.some(s => s.Action.some(a => a.startsWith('sqs:Send'))));
});

test('refuse to replace an existing boundary or silently leave roles unbounded', () => {
  const role = {Type:'AWS::IAM::Role',Properties:{PermissionsBoundary:'existing'}};
  assert.throws(() => restrictTemplate({Resources:{role}},account,'guard'));
  assert.throws(() => restrictTemplate({Resources:{}},account,'guard'));
});
