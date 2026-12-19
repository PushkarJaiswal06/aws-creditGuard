import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Use the existing CDK stack but publish its single Lambda bundle to a private
// pilot bucket. This avoids a general-purpose CDK bootstrap in the account.
const account = process.env.CREDIT_GUARD_EXPECTED_ACCOUNT_ID;
const key = process.env.CREDIT_GUARD_S02_ASSET_KEY;
if (!/^\d{12}$/.test(account ?? '') || !/^workers-[a-f0-9]{64}\.zip$/.test(key ?? '')) {
  throw new Error('Expected scoped account and content-addressed Lambda asset');
}
const directory = resolve('cdk.out/s02-private');
const path = resolve(directory, 'assembly/CreditGuardS02ResponseStack-s02-pilot.template.json');
const template = JSON.parse(readFileSync(path, 'utf8'));
const bucket = `credit-guard-s02-pilot-${account}`;
let functions = 0;
for (const resource of Object.values(template.Resources)) {
  if (resource.Type === 'AWS::Lambda::Function') {
    const props = resource.Properties;
    if (props.Code?.S3Bucket !== `cdk-hnb659fds-assets-${account}-us-east-1` ||
        typeof props.Code.S3Key !== 'string' ||
        props.Environment?.Variables?.CREDIT_GUARD_MUTATIONS_ENABLED !== 'false') {
      throw new Error('Unexpected worker asset or mutation configuration');
    }
    props.Code = { S3Bucket: bucket, S3Key: key };
    functions++;
  }
  if (resource.Type === 'AWS::Events::Rule' &&
      resource.Properties.Name === 'credit-guard-scheduled-investigator-s02-pilot' &&
      resource.Properties.State !== 'DISABLED') {
    throw new Error('Scheduled investigation must start disabled');
  }
}
if (functions !== 9) throw new Error('Unexpected worker count');
delete template.Parameters?.BootstrapVersion;
delete template.Rules?.CheckBootstrapVersion;
const body = JSON.stringify(template);
if (Buffer.byteLength(body) > 51200) throw new Error('Stack template exceeds inline CloudFormation limit');
if (body.includes('cdk-hnb659fds') || body.includes('BootstrapVersion')) throw new Error('Unresolved bootstrap reference');
writeFileSync(resolve(directory, 'response-template.json'), body);
console.log(`Prepared disarmed response template with ${functions} workers`);
