import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  parseFunding, parsePriceCatalog, parseResponseControlState, parseWorkloadIntent,
  SCHEMA_VERSION_V1,
} from '../packages/contracts/dist/index.js';
import { buildDefaultCedarPolicySet } from '../services/response/dist/index.js';

const directory = resolve('cdk.out/s02-private');
const read = name => JSON.parse(readFileSync(resolve(directory, name), 'utf8').replace(/^\uFEFF/, ''));
const facts = read('live-workload-facts.json');
const priceCatalog = parsePriceCatalog(read('lambda-price-catalog.json'));
const accountAlias = 's02-pilot';
const region = 'us-east-1';
const name = 'credit-guard-s02-pilot-rehearsal';
const resourceId = `lambda:${name}`;
const account = facts.account;
const observedAtUtc = new Date(facts.observedAtUtc).toISOString();
const config = facts.configuration;
if (!/^\d{12}$/.test(account) || config.FunctionArn !== `arn:aws:lambda:${region}:${account}:function:${name}` ||
    config.Architectures?.[0] !== 'x86_64' || config.State !== 'Active' ||
    config.LastUpdateStatus !== 'Successful' || !config.RevisionId ||
    facts.plan.accountPlanType !== 'FREE' || facts.plan.accountPlanRemainingCredits?.unit !== 'USD') {
  throw new Error('Live workload or Free-plan scope is not ready');
}
const reservation = facts.reservation?.prior;
if (reservation !== null && (!Number.isSafeInteger(reservation) || reservation < 0)) {
  throw new Error('Missing verified concurrency reservation');
}
const rates = new Map(priceCatalog.rates.map(rate => [rate.meter, rate]));
// The dedicated fixture is expected to be idle outside explicitly generated work.
// The alert floor is the cost of one real billed invocation at the public rate,
// using the actual configured memory and the bounded handler's intended duration.
const request = rates.get('lambda-requests');
const duration = rates.get('lambda-duration');
const perInvocation = Number(request.ratePerUnitDivisorUsd) / request.unitDivisor +
  Number(duration.ratePerUnitDivisorUsd) / duration.unitDivisor * config.MemorySize / 1024 * 0.5;
const alertFloor = perInvocation.toFixed(10);
const policyVersion = 'pilot-ask-v1';
const intent = parseWorkloadIntent({
  schemaVersion: SCHEMA_VERSION_V1, intentRevision: 1, accountAlias, region, resourceId,
  service: 'aws-lambda', protectionStatus: 'opted-in',
  protectedWindows: [], plannedWorkWindows: [], optedInActions: ['set-lambda-concurrency-cap'],
  triggerType: 'sqs',
  currentConfig: {
    reservedConcurrentExecutions: reservation, configVersion: config.RevisionId, observedAtUtc,
    lastModifiedUtc: new Date(config.LastModified).toISOString(), maxAgeSeconds: 300,
  },
  baseline: { expectedRequestsPerHour: 0, expectedGbSecondsPerHour: 0, expectedHourlyCostUsd: '0' },
  impactThreshold: { minSpikeMultiplier: 2, minHourlyIncreaseUsd: alertFloor, minHorizonImpactUsd: alertFloor },
  proposedCapConcurrency: 0,
  // Queue binding from a live GetQueueAttributes read at bootstrap time. The
  // scheduled investigator replaces it with a fresh live snapshot on each run.
  queueSnapshot: facts.queue ? {
    queueName: facts.queue.queueName,
    queuedItems: facts.queue.visible + facts.queue.inFlight,
    oldestItemAgeSeconds: facts.queue.visible + facts.queue.inFlight === 0 ? 0 : (() => { throw new Error('Bootstrap queue must be idle'); })(),
    arrivalRatePerMinute: 0,
    observedAtUtc: new Date(facts.queue.observedAtUtc).toISOString(),
    maxAgeSeconds: 300,
  } : null,
  updatedBy: 'pilot-owner-approved', updatedAtUtc: observedAtUtc,
});
const controlState = parseResponseControlState({
  schemaVersion: SCHEMA_VERSION_V1, accountAlias, expectedAwsAccountId: account, region,
  resourceId, protectionStatus: 'opted-in', globalPause: false, dryRun: true,
  emergencyBrakeEnabled: false, policyVersion, standingPolicies: [],
  cedarPolicySet: buildDefaultCedarPolicySet({ policyVersion, accountAlias, region, resourceId, maxConcurrencyCap: 2 }),
  updatedAtUtc: observedAtUtc,
});
const funding = parseFunding({
  schemaVersion: SCHEMA_VERSION_V1, fundingId: 'pilot-free-tier-live',
  accountAlias, accountMode: 'free', currency: 'USD', source: 'aws-freetier-api',
  isManualInput: false, availableCreditsUsd: String(facts.plan.accountPlanRemainingCredits.amount),
  creditsObservedAtUtc: observedAtUtc, maxSnapshotAgeSeconds: 3600,
  billingWatermarkUtc: null, watermarkOverlapKnown: false,
  planExpiresAtUtc: new Date(facts.plan.accountPlanExpirationDate).toISOString(),
  eligibleServices: ['aws-lambda'], eventReserve: null,
});
const document = {
  tableName: 'credit-guard-response-s02-pilot',
  region, expectedAwsAccountId: account, controlState, intent, priceCatalog, funding, actors: [],
};
writeFileSync(resolve(directory, 'bootstrap.json'), JSON.stringify(document, null, 2) + '\n');
console.log('Prepared validated, disarmed bootstrap using live configuration, credit and price data.');
