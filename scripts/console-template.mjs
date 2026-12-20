// CloudFormation template for the hosted Credit Guard operator console (one stack per alias).
// One Lambda runs the live dashboard server behind a Function URL. Its role can only READ the
// response table (GetItem/Query, never the CALLBACK# vault) and look up the operator's MFA
// setting in the Cognito pool. Every AWS write is explicitly denied: approvals still go
// through the JWT-protected API Gateway route and the separate, armed executor.

export const CONSOLE_DENIED_WRITE_ACTIONS = [
  'dynamodb:PutItem',
  'dynamodb:UpdateItem',
  'dynamodb:DeleteItem',
  'dynamodb:BatchWriteItem',
  'dynamodb:TransactWriteItems',
  'lambda:PutFunctionConcurrency',
  'lambda:DeleteFunctionConcurrency',
  'lambda:UpdateFunctionConfiguration',
  'ec2:StartInstances',
  'ec2:StopInstances',
  'ec2:TerminateInstances',
  'states:SendTaskSuccess',
  'states:SendTaskFailure',
  'states:StartExecution',
  'iam:*',
];

export function buildConsoleTemplate(p) {
  for (const k of ['alias', 'accountId', 'region', 'tableName', 'userPoolId', 'issuer', 'clientId', 'approvalApiUrl', 'cognitoDomain', 'targetResourceId', 'codeBucket', 'codeKey']) {
    if (typeof p[k] !== 'string' || p[k].length === 0) throw new Error(`console template: missing ${k}`);
  }
  if (!/^\d{12}$/.test(p.accountId)) throw new Error('console template: accountId must be 12 digits');
  if (!/^[a-z0-9-]{3,32}$/.test(p.alias)) throw new Error('console template: bad alias');
  const tableArn = `arn:aws:dynamodb:${p.region}:${p.accountId}:table/${p.tableName}`;
  // Optional (FR-26 on the hosted console): the response stack's resources, so the console can
  // measure the Guard's own running cost with read-only CloudWatch and Step Functions history.
  const guardCost = Array.isArray(p.guardCostResources) && p.guardCostResources.length > 0 ? p.guardCostResources : null;
  const stateMachineArn = guardCost?.find((r) => r.ResourceType === 'AWS::StepFunctions::StateMachine')?.PhysicalResourceId ?? null;
  if (stateMachineArn && !stateMachineArn.startsWith(`arn:aws:states:${p.region}:${p.accountId}:stateMachine:`)) {
    throw new Error('console template: state machine must be in this account and region');
  }
  const guardCostJson = guardCost
    ? JSON.stringify(guardCost.map((r) => ({ LogicalResourceId: r.LogicalResourceId, PhysicalResourceId: r.PhysicalResourceId, ResourceType: r.ResourceType })))
    : null;
  if (guardCostJson && guardCostJson.length > 2500) throw new Error('console template: guard cost resource list is too large for the environment');
  const telemetryStatements = guardCost
    ? [
        { Sid: 'ReadGuardTelemetry', Effect: 'Allow', Action: ['cloudwatch:GetMetricData', 'cloudwatch:GetMetricStatistics'], Resource: '*' },
        ...(stateMachineArn
          ? [
              { Sid: 'ReadGuardWorkflowExecutions', Effect: 'Allow', Action: ['states:ListExecutions'], Resource: stateMachineArn },
              {
                Sid: 'ReadGuardWorkflowHistory',
                Effect: 'Allow',
                Action: ['states:GetExecutionHistory'],
                Resource: `${stateMachineArn.replace(':stateMachine:', ':execution:')}:*`,
              },
            ]
          : []),
      ]
    : [];
  const poolArn = `arn:aws:cognito-idp:${p.region}:${p.accountId}:userpool/${p.userPoolId}`;
  return {
    AWSTemplateFormatVersion: '2010-09-09',
    Description: `Credit Guard hosted operator console (${p.alias}): read-only Lambda behind a Function URL; MFA sign-in via Cognito.`,
    Resources: {
      ConsoleRole: {
        Type: 'AWS::IAM::Role',
        Properties: {
          Description: 'Credit Guard hosted console: read-only table access and Cognito MFA lookup; all writes denied.',
          AssumeRolePolicyDocument: {
            Version: '2012-10-17',
            Statement: [{ Effect: 'Allow', Principal: { Service: 'lambda.amazonaws.com' }, Action: 'sts:AssumeRole' }],
          },
          ManagedPolicyArns: ['arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole'],
          Policies: [
            {
              PolicyName: 'ConsoleReadOnly',
              PolicyDocument: {
                Version: '2012-10-17',
                Statement: [
                  { Sid: 'ReadResponseTable', Effect: 'Allow', Action: ['dynamodb:GetItem', 'dynamodb:Query'], Resource: [tableArn, `${tableArn}/index/*`] },
                  {
                    Sid: 'DenyCallbackTokenVault',
                    Effect: 'Deny',
                    Action: 'dynamodb:*',
                    Resource: [tableArn, `${tableArn}/index/*`],
                    Condition: { 'ForAnyValue:StringLike': { 'dynamodb:LeadingKeys': ['CALLBACK#*'] } },
                  },
                  { Sid: 'OperatorMfaLookup', Effect: 'Allow', Action: ['cognito-idp:AdminGetUser'], Resource: poolArn },
                  ...telemetryStatements,
                  { Sid: 'DenyAllWrites', Effect: 'Deny', Action: CONSOLE_DENIED_WRITE_ACTIONS, Resource: '*' },
                ],
              },
            },
          ],
          Tags: [{ Key: 'Project', Value: 'CreditGuard' }],
        },
      },
      ConsoleFunction: {
        Type: 'AWS::Lambda::Function',
        DependsOn: ['ConsoleLogGroup'],
        Properties: {
          FunctionName: `credit-guard-console-${p.alias}`,
          Description: 'Credit Guard hosted operator console (read-only; approvals proxied to the JWT API).',
          Runtime: 'nodejs22.x',
          Handler: 'index.handler',
          MemorySize: 512,
          Timeout: 30,
          Role: { 'Fn::GetAtt': ['ConsoleRole', 'Arn'] },
          Code: { S3Bucket: p.codeBucket, S3Key: p.codeKey },
          Environment: {
            Variables: {
              CREDIT_GUARD_ACCOUNT_ALIAS: p.alias,
              CREDIT_GUARD_EXPECTED_ACCOUNT_ID: p.accountId,
              CREDIT_GUARD_REGION: p.region,
              CREDIT_GUARD_RESPONSE_TABLE: p.tableName,
              CREDIT_GUARD_TARGET_RESOURCE_ID: p.targetResourceId,
              CREDIT_GUARD_AUTH_ISSUER: p.issuer,
              CREDIT_GUARD_AUTH_AUDIENCE: p.clientId,
              CREDIT_GUARD_APPROVAL_API_URL: p.approvalApiUrl,
              CREDIT_GUARD_COGNITO_DOMAIN: p.cognitoDomain,
              CREDIT_GUARD_COGNITO_USER_POOL_ID: p.userPoolId,
              CREDIT_GUARD_WEB_DIST_DIR: '/var/task/web',
              ...(guardCostJson ? { CREDIT_GUARD_GUARD_COST_RESOURCES_JSON: guardCostJson } : {}),
            },
          },
          Tags: [{ Key: 'Project', Value: 'CreditGuard' }],
        },
      },
      ConsoleUrl: {
        Type: 'AWS::Lambda::Url',
        Properties: { AuthType: 'NONE', TargetFunctionArn: { 'Fn::GetAtt': ['ConsoleFunction', 'Arn'] } },
      },
      ConsoleUrlPermission: {
        Type: 'AWS::Lambda::Permission',
        Properties: {
          Action: 'lambda:InvokeFunctionUrl',
          FunctionName: { Ref: 'ConsoleFunction' },
          Principal: '*',
          FunctionUrlAuthType: 'NONE',
        },
      },
      ConsoleInvokeViaUrlPermission: {
        Type: 'AWS::Lambda::Permission',
        Properties: {
          Action: 'lambda:InvokeFunction',
          FunctionName: { Ref: 'ConsoleFunction' },
          Principal: '*',
          InvokedViaFunctionUrl: true,
        },
      },
      ConsoleLogGroup: {
        Type: 'AWS::Logs::LogGroup',
        DeletionPolicy: 'Delete',
        Properties: { LogGroupName: `/aws/lambda/credit-guard-console-${p.alias}`, RetentionInDays: 14 },
      },
    },
    Outputs: {
      ConsoleUrl: { Value: { 'Fn::GetAtt': ['ConsoleUrl', 'FunctionUrl'] } },
      ConsoleFunctionName: { Value: { Ref: 'ConsoleFunction' } },
    },
  };
}
