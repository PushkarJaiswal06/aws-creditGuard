import { App } from 'aws-cdk-lib';
import { parseEc2PriceCatalog } from '@credit-guard/contracts';
import { CreditGuardEc2IngestionStack } from './ec2-ingestion-stack.js';

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Set ${name} before synthesizing the scoped read-only stack`);
  return value;
}

const app = new App({ analyticsReporting: false });
const publishedBucket = process.env.CREDIT_GUARD_ASSET_BUCKET;
const publishedKey = process.env.CREDIT_GUARD_ASSET_KEY;
if (Boolean(publishedBucket) !== Boolean(publishedKey)) {
  throw new Error('Provide both CREDIT_GUARD_ASSET_BUCKET and CREDIT_GUARD_ASSET_KEY');
}
new CreditGuardEc2IngestionStack(app, 'CreditGuardReadOnly', {
  accountAlias: required('CREDIT_GUARD_ACCOUNT_ALIAS'),
  expectedAwsAccountId: required('CREDIT_GUARD_EXPECTED_ACCOUNT_ID'),
  region: required('CREDIT_GUARD_REGION'),
  instanceIds: required('CREDIT_GUARD_ALLOWED_EC2_IDS').split(',').map(id => id.trim()),
  reserveConcurrency: false,
  livePriceCatalog: parseEc2PriceCatalog(JSON.parse(required('CREDIT_GUARD_EC2_PRICE_CATALOG'))),
  ...(publishedBucket && publishedKey ? { publishedAsset: { bucketName: publishedBucket, objectKey: publishedKey } } : {}),
  ...(process.env.CREDIT_GUARD_INGESTION_ROLE_ARN ? { externalIngestionRoleArn: process.env.CREDIT_GUARD_INGESTION_ROLE_ARN } : {}),
});
app.synth();
