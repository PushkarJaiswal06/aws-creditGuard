import { synthCreditGuardEc2IngestionTemplate } from './ec2-ingestion-stack.js';

const accountAlias = process.env['CREDIT_GUARD_ACCOUNT_ALIAS'] ?? 'winter-fest-demo';
const expectedAwsAccountId =
  process.env['CREDIT_GUARD_EXPECTED_ACCOUNT_ID'] ?? '111122223333';
const region = process.env['CREDIT_GUARD_REGION'] ?? 'us-east-1';

const template = synthCreditGuardEc2IngestionTemplate({
  accountAlias,
  expectedAwsAccountId,
  region,
});

process.stdout.write(`${JSON.stringify(template, null, 2)}\n`);
