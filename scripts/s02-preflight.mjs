// V7 / FR-16. Read-only inventory for a dedicated SQS rehearsal. Never authorizes a write.
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const region = 'us-east-1';
const integer = value => Number.isSafeInteger(value) && value >= 0;
class InventoryBlock extends Error {}
const stop = reason => { throw new InventoryBlock(reason); };

function awsRead(profile, args) {
  const raw = execFileSync('aws', [...args, '--profile', profile, '--region', region,
    '--no-cli-pager', '--no-cli-auto-prompt', '--output', 'json'], {
    encoding: 'utf8', timeout: 30000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  // The CLI can emit an empty response for an absent reservation. A JMESPath
  // object projection below makes absence explicit. Never infer it from silence.
  return JSON.parse(raw);
}

export function inspectRehearsal({ profile, targetArn, queueArn }, read = awsRead) {
  const result = { region, readOnly: true, mutationAuthorized: false, status: 'blocked' };
  let stage = 'scope';
  try {
    const account = /^arn:aws:lambda:us-east-1:(\d{12}):function:[A-Za-z0-9_-]{1,64}$/.exec(targetArn)?.[1];
    const queue = /^arn:aws:sqs:us-east-1:(\d{12}):[A-Za-z0-9_-]+(?:\.fifo)?$/.exec(queueArn);
    if (!account || queue?.[1] !== account || !/^[\w][\w.-]*$/.test(profile ?? '')) stop('scope');
    const request = (service, operation, ...args) => {
      stage = operation;
      try {
        const data = read(profile, [service, operation, ...args]);
        if (!data || typeof data !== 'object' || Array.isArray(data)) stop('unreadable');
        return data;
      } catch {
        // Never include CLI stderr, arguments, ARNs, tags or raw AWS responses.
        stop('read-failed');
      }
    };
    const identity = request('sts', 'get-caller-identity');
    if (identity.Account !== account ||
        identity.Arn !== 'arn:aws:iam::' + account + ':user/credit-guard-pilot-deployer') stop('identity');
    const fn = (operation, ...args) => request('lambda', operation, '--function-name', targetArn, ...args);
    const config = () => fn('get-function-configuration', '--query',
      '{arn:FunctionArn,state:State,update:LastUpdateStatus,revision:RevisionId}');
    const before = config();
    if (before.arn !== targetArn || before.state !== 'Active' || before.update !== 'Successful' ||
        typeof before.revision !== 'string' || !before.revision) stop('target-not-stable');
    const { Tags } = request('lambda', 'list-tags', '--resource', targetArn);
    if (Tags?.Project !== 'CreditGuard' || Tags?.Purpose !== 'Pilot') stop('pilot-tags');
    const limits = request('lambda', 'get-account-settings').AccountLimit;
    if (!integer(limits?.ConcurrentExecutions) || !integer(limits.UnreservedConcurrentExecutions) ||
        limits.UnreservedConcurrentExecutions > limits.ConcurrentExecutions) stop('invalid-limits');
    result.regionalLimit = limits.ConcurrentExecutions;
    result.unreservedPool = limits.UnreservedConcurrentExecutions;
    const reservation = () => {
      const { prior } = fn('get-function-concurrency', '--query', '{prior:ReservedConcurrentExecutions}');
      if (prior !== null && !integer(prior)) stop('unknown-reservation');
      return prior;
    };
    result.priorReservation = reservation();
    if (result.priorReservation === 0) stop('already-paused');
    const provisioned = fn('list-provisioned-concurrency-configs');
    if (provisioned.NextMarker || provisioned.NextToken ||
        !Array.isArray(provisioned.ProvisionedConcurrencyConfigs) ||
        provisioned.ProvisionedConcurrencyConfigs.length) stop('provisioned-or-unknown');
    const mappings = fn('list-event-source-mappings');
    if (mappings.NextMarker || mappings.NextToken || !Array.isArray(mappings.EventSourceMappings) ||
        mappings.EventSourceMappings.length !== 1) stop('mapping-count');
    const mapping = mappings.EventSourceMappings[0];
    if (mapping?.FunctionArn !== targetArn || mapping.EventSourceArn !== queueArn ||
        mapping.State !== 'Enabled') stop('mapping-mismatch');
    const after = config();
    if (after.arn !== targetArn || after.revision !== before.revision ||
        after.state !== 'Active' || after.update !== 'Successful' ||
        reservation() !== result.priorReservation) stop('target-changed');
    result.status = 'inventory-confirmed';
  } catch (error) {
    result.stage = stage;
    result.reason = error instanceof InventoryBlock ? error.message : 'invalid-response';
  }
  return { ...result, observedAtUtc: new Date().toISOString() };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = inspectRehearsal({
    profile: process.env.AWS_PROFILE,
    targetArn: process.env.CREDIT_GUARD_ALLOWED_MUTATION_ARN,
    queueArn: process.env.CREDIT_GUARD_EXPECTED_QUEUE_ARN,
  });
  console.log(JSON.stringify(result, null, 2));
  if (result.status !== 'inventory-confirmed') process.exitCode = 1;
}
