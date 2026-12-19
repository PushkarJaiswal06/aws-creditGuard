import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectRehearsal } from './s02-preflight.mjs';

const account = '111122223333';
const targetArn = 'arn:aws:lambda:us-east-1:' + account + ':function:rehearsal';
const queueArn = 'arn:aws:sqs:us-east-1:' + account + ':rehearsal';
const scope = { profile: 'test', targetArn, queueArn };
const config = { arn: targetArn, state: 'Active', update: 'Successful', revision: 'a' };
const mapping = { FunctionArn: targetArn, EventSourceArn: queueArn, State: 'Enabled' };
const defaults = {
  'get-caller-identity': { Account: account, Arn: 'arn:aws:iam::' + account + ':user/credit-guard-pilot-deployer' },
  'get-function-configuration': config,
  'list-tags': { Tags: { Project: 'CreditGuard', Purpose: 'Pilot' } },
  'get-account-settings': { AccountLimit: { ConcurrentExecutions: 10, UnreservedConcurrentExecutions: 10 } },
  'get-function-concurrency': { prior: null },
  'list-provisioned-concurrency-configs': { ProvisionedConcurrencyConfigs: [] },
  'list-event-source-mappings': { EventSourceMappings: [mapping] },
};

function check(overrides = {}, input = scope) {
  const calls = [];
  const result = inspectRehearsal(input, (profile, [service, operation, ...args]) => {
    calls.push({ profile, service, operation, args });
    const data = { ...defaults, ...overrides }[operation];
    return typeof data === 'function' ? data() : data;
  });
  for (const { profile, service, operation, args } of calls) {
    assert.equal(profile, scope.profile);
    assert.ok(Object.hasOwn(defaults, operation));
    assert.equal(service, operation === 'get-caller-identity' ? 'sts' : 'lambda');
    if (service === 'lambda' && operation !== 'get-account-settings') assert.equal(args[1], targetArn);
  }
  assert.equal(result.mutationAuthorized, false);
  assert.doesNotMatch(JSON.stringify(result), /arn:|111122223333|secret/);
  return { calls, result };
}

test('absent and positive reservations remain distinct and are read twice', () => {
  for (const prior of [null, 2]) {
    const { calls, result } = check({ 'get-function-concurrency': { prior } });
    assert.equal(result.status, 'inventory-confirmed');
    assert.equal(result.priorReservation, prior);
    assert.equal(result.regionalLimit, 10);
    assert.equal(calls.filter(c => c.operation === 'get-function-concurrency').length, 2);
  }
});

test('refuses wrong scope before any AWS request and stops on root identity', () => {
  for (const patch of [{ profile: '' }, { targetArn: targetArn + ':alias' },
    { queueArn: queueArn.replace(account, '444455556666') }, { targetArn: targetArn.replace('east', 'west') }]) {
    assert.equal(check({}, { ...scope, ...patch }).calls.length, 0);
  }
  const denied = check({ 'get-caller-identity': { Account: account, Arn: 'arn:aws:iam::' + account + ':root' } });
  assert.equal(denied.calls.length, 1);
  assert.equal(denied.result.reason, 'identity');
});

for (const [name, operation, response, reason] of [
  ['zero', 'get-function-concurrency', { prior: 0 }, 'already-paused'],
  ['missing', 'get-function-concurrency', {}, 'unknown-reservation'],
  ['denied', 'list-tags', () => { throw new Error('secret ' + targetArn); }, 'read-failed'],
  ['untagged', 'list-tags', { Tags: {} }, 'pilot-tags'],
  ['updating', 'get-function-configuration', { ...config, update: 'InProgress' }, 'target-not-stable'],
  ['limits', 'get-account-settings', {}, 'invalid-limits'],
  ['provisioned', 'list-provisioned-concurrency-configs', { ProvisionedConcurrencyConfigs: [{}] }, 'provisioned-or-unknown'],
  ['partial', 'list-event-source-mappings', { EventSourceMappings: [mapping], NextMarker: 'next' }, 'mapping-count'],
  ['multiple', 'list-event-source-mappings', { EventSourceMappings: [mapping, mapping] }, 'mapping-count'],
  ['wrong queue', 'list-event-source-mappings', { EventSourceMappings: [{ ...mapping, EventSourceArn: 'other' }] }, 'mapping-mismatch'],
]) {
  test('blocks ' + name, () => {
    const { result } = check({ [operation]: response });
    assert.equal(result.status, 'blocked');
    assert.equal(result.reason, reason);
  });
}

test('detects concurrent configuration and reservation changes independently', () => {
  const configs = [config, { ...config, revision: 'b' }];
  const values = [{ prior: null }, { prior: 2 }];
  assert.equal(check({ 'get-function-configuration': () => configs.shift() }).result.reason, 'target-changed');
  assert.equal(check({ 'get-function-concurrency': () => values.shift() }).result.reason, 'target-changed');
});
