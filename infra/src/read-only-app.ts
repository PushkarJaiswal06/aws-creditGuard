import { App } from 'aws-cdk-lib';
import { CreditGuardEc2IngestionStack } from './ec2-ingestion-stack.js';

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Set ${name} before synthesizing the scoped read-only stack`);
  return value;
}

const app = new App({ analyticsReporting: false });
new CreditGuardEc2IngestionStack(app, 'CreditGuardReadOnly', {
  accountAlias: required('CREDIT_GUARD_ACCOUNT_ALIAS'),
  expectedAwsAccountId: required('CREDIT_GUARD_EXPECTED_ACCOUNT_ID'),
  region: required('CREDIT_GUARD_REGION'),
  instanceIds: required('CREDIT_GUARD_ALLOWED_EC2_IDS').split(',').map(id => id.trim()),
  reserveConcurrency: false,
});
app.synth();
