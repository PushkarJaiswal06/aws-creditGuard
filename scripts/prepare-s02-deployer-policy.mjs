import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Generates a private, temporary managed policy for the dedicated pilot identity.
// The account identifier is supplied in the environment and never tracked.
const account = process.env.CREDIT_GUARD_EXPECTED_ACCOUNT_ID;
if (!/^\d{12}$/.test(account ?? '')) throw new Error('A scoped AWS account is required');
const region = 'us-east-1';
const arn = (service, resource) => `arn:aws:${service}:${region}:${account}:${resource}`;
const roles = `arn:aws:iam::${account}:role/CreditGuardS02*`;
const functions = [arn('lambda', 'function:CreditGuardS02*'), arn('lambda', 'function:credit-guard-s02-pilot-rehearsal')];
const bucket = `arn:aws:s3:::credit-guard-s02-pilot-${account}`;
const allow = (Action, Resource, Condition) => ({ Effect: 'Allow', Action, Resource, ...(Condition ? { Condition } : {}) });
const regional = { StringEquals: { 'aws:RequestedRegion': region } };
const permissions = [
  allow(['cloudformation:CreateStack','cloudformation:UpdateStack','cloudformation:DeleteStack','cloudformation:DescribeStacks','cloudformation:DescribeStackEvents','cloudformation:DescribeStackResources','cloudformation:ListStackResources','cloudformation:GetTemplate'], [
    arn('cloudformation','stack/CreditGuardS02PilotWorkload/*'),
    arn('cloudformation','stack/CreditGuardS02ResponseStack-s02-pilot/*'),
  ]),
  allow(['cloudformation:ValidateTemplate','cloudformation:ListStacks','lambda:ListFunctions','lambda:GetAccountSettings','cloudwatch:GetMetricData','cloudwatch:GetMetricStatistics','cloudwatch:ListMetrics','cognito-idp:CreateUserPool','cognito-idp:ListUserPools'], '*', regional),
  allow(['iam:CreateRole','iam:DeleteRole','iam:GetRole','iam:TagRole','iam:UntagRole','iam:PutRolePolicy','iam:GetRolePolicy','iam:DeleteRolePolicy','iam:ListRolePolicies','iam:ListAttachedRolePolicies','iam:UpdateAssumeRolePolicy'], roles),
  allow('iam:PassRole', roles, { StringEquals: { 'iam:PassedToService': ['lambda.amazonaws.com','states.amazonaws.com','states.us-east-1.amazonaws.com'] } }),
  allow(['lambda:CreateFunction','lambda:DeleteFunction','lambda:GetFunction','lambda:GetFunctionConfiguration','lambda:UpdateFunctionCode','lambda:UpdateFunctionConfiguration','lambda:AddPermission','lambda:RemovePermission','lambda:GetPolicy','lambda:TagResource','lambda:UntagResource','lambda:ListTags','lambda:GetFunctionConcurrency','lambda:ListProvisionedConcurrencyConfigs','lambda:InvokeFunction'], functions),
  allow(['lambda:CreateEventSourceMapping','lambda:GetEventSourceMapping','lambda:UpdateEventSourceMapping','lambda:DeleteEventSourceMapping','lambda:ListEventSourceMappings'], '*', regional),
  allow(['lambda:TagResource','lambda:UntagResource','lambda:ListTags'], arn('lambda','event-source-mapping:*')),
  allow(['sqs:CreateQueue','sqs:DeleteQueue','sqs:GetQueueAttributes','sqs:GetQueueUrl','sqs:SetQueueAttributes','sqs:TagQueue','sqs:UntagQueue','sqs:ListQueueTags','sqs:SendMessage'], arn('sqs','credit-guard-s02-pilot-rehearsal')),
  allow(['dynamodb:CreateTable','dynamodb:DeleteTable','dynamodb:DescribeTable','dynamodb:UpdateTable','dynamodb:UpdateContinuousBackups','dynamodb:DescribeContinuousBackups','dynamodb:UpdateTimeToLive','dynamodb:DescribeTimeToLive','dynamodb:TagResource','dynamodb:UntagResource','dynamodb:ListTagsOfResource','dynamodb:GetItem','dynamodb:PutItem','dynamodb:UpdateItem','dynamodb:DeleteItem','dynamodb:ConditionCheckItem','dynamodb:Query'], [arn('dynamodb','table/credit-guard-response-s02-pilot'),arn('dynamodb','table/credit-guard-response-s02-pilot/index/*')]),
  allow(['events:PutRule','events:DeleteRule','events:DescribeRule','events:PutTargets','events:RemoveTargets','events:ListTargetsByRule','events:EnableRule','events:DisableRule','events:TagResource','events:UntagResource','events:ListTagsForResource'], [arn('events','rule/credit-guard-outbox-retry-s02-pilot'),arn('events','rule/credit-guard-scheduled-investigator-s02-pilot'),arn('events','rule/credit-guard-ec2-state-s02-pilot')]),
  allow(['states:CreateStateMachine','states:DeleteStateMachine','states:UpdateStateMachine','states:DescribeStateMachine','states:TagResource','states:UntagResource','states:ListTagsForResource','states:ListExecutions','states:StartExecution'], arn('states','stateMachine:credit-guard-s02-response-s02-pilot')),
  allow(['states:DescribeExecution','states:GetExecutionHistory','states:StopExecution'], arn('states','execution:credit-guard-s02-response-s02-pilot:*')),
  allow(['logs:CreateLogGroup','logs:DeleteLogGroup','logs:PutRetentionPolicy','logs:DeleteRetentionPolicy','logs:TagResource','logs:UntagResource','logs:ListTagsForResource','logs:DescribeLogStreams','logs:GetLogEvents','logs:FilterLogEvents'], [arn('logs','log-group:/aws/lambda/credit-guard-s02-pilot-rehearsal*'),arn('logs','log-group:/aws/lambda/CreditGuardS02*'),arn('logs','log-group:/aws/vendedlogs/states/credit-guard*'),arn('logs','log-group:/aws/stepfunctions/credit-guard*'),arn('logs','log-group:CreditGuardS02*')]),
  allow(['logs:DescribeLogGroups','logs:CreateLogDelivery','logs:GetLogDelivery','logs:UpdateLogDelivery','logs:DeleteLogDelivery','logs:ListLogDeliveries','logs:PutResourcePolicy','logs:DescribeResourcePolicies'], '*', regional),
  allow(['apigateway:GET','apigateway:POST','apigateway:PUT','apigateway:PATCH','apigateway:DELETE'], [`arn:aws:apigateway:${region}::/apis`,`arn:aws:apigateway:${region}::/apis/*`,`arn:aws:apigateway:${region}::/tags/*`]),
  allow(['cognito-idp:DescribeUserPool','cognito-idp:UpdateUserPool','cognito-idp:DeleteUserPool','cognito-idp:GetUserPoolMfaConfig','cognito-idp:SetUserPoolMfaConfig','cognito-idp:TagResource','cognito-idp:UntagResource','cognito-idp:ListTagsForResource','cognito-idp:CreateUserPoolClient','cognito-idp:DescribeUserPoolClient','cognito-idp:UpdateUserPoolClient','cognito-idp:DeleteUserPoolClient','cognito-idp:CreateUserPoolDomain','cognito-idp:DescribeUserPoolDomain','cognito-idp:DeleteUserPoolDomain','cognito-idp:CreateGroup','cognito-idp:GetGroup','cognito-idp:DeleteGroup','cognito-idp:AdminCreateUser','cognito-idp:AdminGetUser','cognito-idp:AdminAddUserToGroup','cognito-idp:AdminDeleteUser'], arn('cognito-idp','userpool/*')),
  allow(['sns:CreateTopic','sns:DeleteTopic','sns:GetTopicAttributes','sns:SetTopicAttributes','sns:TagResource','sns:UntagResource','sns:ListTagsForResource','sns:Subscribe','sns:ListSubscriptionsByTopic','sns:Unsubscribe'], arn('sns','credit-guard-*s02-pilot*')),
  allow(['sns:GetSubscriptionAttributes','sns:Unsubscribe'], arn('sns','credit-guard-*s02-pilot*:*')),
  allow(['s3:CreateBucket','s3:DeleteBucket','s3:GetBucketLocation','s3:ListBucket','s3:PutBucketPublicAccessBlock','s3:GetBucketPublicAccessBlock','s3:PutBucketTagging','s3:GetBucketTagging'], bucket),
  allow(['s3:PutObject','s3:GetObject','s3:DeleteObject'], `${bucket}/*`),
  // EC2 discovery for setup-guard and opt-in tagging of chosen instances only.
  allow(['ec2:DescribeInstances','ec2:DescribeInstanceAttribute','ec2:DescribeVolumes','pricing:GetProducts'], '*'),
  allow('ec2:CreateTags', arn('ec2','instance/*'), { StringEquals: { 'aws:RequestTag/credit-guard:opt-in': 'true' }, 'ForAllValues:StringEquals': { 'aws:TagKeys': ['credit-guard:opt-in'] } }),
];
// Split into two managed policies to keep each within IAM's policy size limit.
const split = 13;
const directory = resolve('cdk.out/s02-private');
mkdirSync(directory, { recursive: true });
for (const [name, statements] of [['CreditGuardS02PilotProvisioning', permissions.slice(0, split)], ['CreditGuardS02PilotServices', permissions.slice(split)]]) {
  const doc = { Version: '2012-10-17', Statement: statements };
  if (JSON.stringify(doc).length > 6144) throw new Error(`${name} exceeds managed policy size`);
  writeFileSync(resolve(directory, `${name}.json`), JSON.stringify(doc, null, 2) + '\n');
  console.log(`Prepared ${name}.json`);
}
