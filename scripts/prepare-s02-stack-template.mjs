import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Use the existing CDK stack but publish its single Lambda bundle to a private
// pilot bucket. This avoids a general-purpose CDK bootstrap in the account.
const account = process.env.CREDIT_GUARD_EXPECTED_ACCOUNT_ID;
const key = process.env.CREDIT_GUARD_S02_ASSET_KEY;
const alias = process.env.CREDIT_GUARD_ACCOUNT_ALIAS ?? 's02-pilot';
const targetName = process.env.CREDIT_GUARD_TARGET_FUNCTION_NAME ?? 'credit-guard-s02-pilot-rehearsal';
if (!/^[a-z0-9-]{3,32}$/.test(alias) || !/^[A-Za-z0-9-_]{1,64}$/.test(targetName)) {
  throw new Error('Expected a lowercase alias and a valid Lambda function name');
}
const actionable = [...new Set([targetName, ...(process.env.CREDIT_GUARD_ACTIONABLE_FUNCTION_NAMES ?? '').split(',').map((n) => n.trim()).filter(Boolean)])];
if (actionable.some((n) => !/^[A-Za-z0-9-_]{1,64}$/.test(n) || /^CreditGuardS02/i.test(n))) {
  throw new Error('Actionable functions must be exact names outside the Guard');
}
const expectedTargetArn = actionable.map((n) => `arn:aws:lambda:us-east-1:${account}:function:${n}`).join(',');
if (!/^\d{12}$/.test(account ?? '') || !/^workers-[a-f0-9]{64}\.zip$/.test(key ?? '')) {
  throw new Error('Expected scoped account and content-addressed Lambda asset');
}
const directory = resolve(process.env.CREDIT_GUARD_PRIVATE_DIR ?? 'cdk.out/s02-private');
const path = resolve(directory, `assembly/CreditGuardS02ResponseStack-${alias}.template.json`);
const template = JSON.parse(readFileSync(path, 'utf8'));
const bucket = `credit-guard-${alias}-${account}`;
let functions = 0;
const handlers = [];
for (const resource of Object.values(template.Resources)) {
  if (resource.Type === 'AWS::Lambda::Function') {
    const props = resource.Properties;
    if (props.Code?.S3Bucket !== `cdk-hnb659fds-assets-${account}-us-east-1` ||
        typeof props.Code.S3Key !== 'string' ||
        props.Environment?.Variables?.CREDIT_GUARD_MUTATIONS_ENABLED !== 'false' ||
        props.Environment?.Variables?.CREDIT_GUARD_ALLOWED_MUTATION_ARN !== expectedTargetArn ||
        (props.Environment?.Variables?.CREDIT_GUARD_EC2_ARMED !== undefined &&
         props.Environment.Variables.CREDIT_GUARD_EC2_ARMED !== 'false')) {
      throw new Error('Unexpected worker asset or mutation configuration');
    }
    if (props.Handler === 'index.scheduledInvestigatorHandler' &&
      props.Environment.Variables.CREDIT_GUARD_TARGET_FUNCTION_NAME !== targetName) {
      throw new Error('Scheduled investigator target mismatch');
    }
    props.Code = { S3Bucket: bucket, S3Key: key };
    handlers.push(props.Handler);
    functions++;
  }
  if (resource.Type === 'AWS::Events::Rule' &&
      resource.Properties.Name === `credit-guard-scheduled-investigator-${alias}` &&
      resource.Properties.State !== 'DISABLED') {
    throw new Error('Scheduled investigation must start disabled');
  }
}
// Exact worker inventory: every handler once, nothing extra. The operator-write
// worker serves hosted guardrail and settings writes behind the JWT + MFA route.
const expectedHandlers = ['initCallback', 'approvalEndpoint', 'retryOutboxDelivery', 'scheduledInvestigator',
  'consumeAndLock', 'executeCap', 'recoverAmbiguous', 'verifyFollowUp', 'executeUndo', 'operatorWrite']
  .map((h) => `index.${h}Handler`).sort();
if (functions !== expectedHandlers.length ||
    JSON.stringify([...handlers].sort()) !== JSON.stringify(expectedHandlers)) {
  throw new Error('Unexpected worker count');
}
if (process.env.CREDIT_GUARD_S02_MANUAL_STAGE === 'true') {
  // CloudFormation's API Gateway V2 stage provider adds system tags and can
  // require an undocumented TagResource IAM action on the stage collection.
  // Create the untagged default stage after the authenticated route exists.
  const stages = Object.entries(template.Resources).filter(([, r]) => r.Type === 'AWS::ApiGatewayV2::Stage');
  if (stages.length !== 1 || stages[0][1].Properties?.StageName !== '$default' ||
      stages[0][1].Properties?.AutoDeploy !== true) throw new Error('Unexpected default API stage');
  const [logicalId] = stages[0];
  delete template.Resources[logicalId];
  if (JSON.stringify(template).includes(logicalId)) throw new Error('Stage still referenced by stack resource');
  console.log('Default API stage must be created after the stack completes');
}
if (process.env.CREDIT_GUARD_S02_MANUAL_SUBSCRIPTION === 'true') {
  // A pending email confirmation is not a usable subscription ARN during
  // rollback. Subscribe after successful stack creation instead.
  const subscriptions = Object.entries(template.Resources).filter(([, r]) => r.Type === 'AWS::SNS::Subscription');
  if (subscriptions.length !== 1 || subscriptions[0][1].Properties?.Protocol !== 'email') {
    throw new Error('Unexpected operator subscription');
  }
  const [logicalId] = subscriptions[0];
  delete template.Resources[logicalId];
  if (JSON.stringify(template).includes(logicalId)) throw new Error('Subscription still referenced by stack resource');
  console.log('Operator email subscription must be created after the stack completes');
}
delete template.Parameters?.BootstrapVersion;
delete template.Rules?.CheckBootstrapVersion;
const body = JSON.stringify(template);
// Above 51,200 bytes deploy-s02 uploads the template to the private Guard bucket (1 MB limit).
if (Buffer.byteLength(body) > 1_000_000) throw new Error('Stack template exceeds the CloudFormation template URL limit');
if (body.includes('cdk-hnb659fds') || body.includes('BootstrapVersion')) throw new Error('Unresolved bootstrap reference');
writeFileSync(resolve(directory, 'response-template.json'), body);
console.log(`Prepared disarmed response template with ${functions} workers`);
