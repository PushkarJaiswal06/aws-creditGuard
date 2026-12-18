import {
  AccountAliasSchema,
  AwsRegionSchema,
  ContractValidationError,
  NonEmptyIdSchema,
  parseWithBoundary,
} from '@credit-guard/contracts';
import { buildS02ApprovalStateMachineDefinition } from '@credit-guard/response';
import {
  App,
  CfnOutput,
  Duration,
  RemovalPolicy,
  Stack,
  type StackProps,
  aws_dynamodb as dynamodb,
  aws_iam as iam,
  aws_logs as logs,
  aws_stepfunctions as sfn,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';

export interface CreditGuardS02ResponseStackProps extends StackProps {
  readonly accountAlias: string;
  readonly expectedAwsAccountId: string;
  readonly region: string;
  readonly functionNamePrefix?: string;
}

export const READ_ONLY_INVESTIGATOR_ACTIONS = [
  'lambda:GetFunctionConfiguration',
  'lambda:GetFunctionConcurrency',
  'cloudwatch:GetMetricData',
  'sqs:GetQueueAttributes',
  'sts:GetCallerIdentity',
] as const;

export const SCOPED_EXECUTOR_LAMBDA_WRITE_ACTIONS = [
  'lambda:PutFunctionConcurrency',
  'lambda:DeleteFunctionConcurrency',
  'lambda:GetFunctionConfiguration',
  'lambda:GetFunctionConcurrency',
] as const;

export class CreditGuardS02ResponseStack extends Stack {
  public readonly responseTable: dynamodb.Table;
  public readonly investigatorRole: iam.Role;
  public readonly executorRole: iam.Role;
  public readonly stateMachine: sfn.StateMachine;

  public constructor(scope: Construct, id: string, props: CreditGuardS02ResponseStackProps) {
    const accountAlias = parseWithBoundary('accountAlias', AccountAliasSchema, props.accountAlias);
    const region = parseWithBoundary('region', AwsRegionSchema, props.region);
    if (!/^\d{12}$/.test(props.expectedAwsAccountId)) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'CreditGuardS02ResponseStackProps',
        'expectedAwsAccountId must be a 12-digit AWS account ID',
        [{ path: 'expectedAwsAccountId', message: 'Expected 12-digit AWS account ID' }],
      );
    }
    const functionPrefix = parseWithBoundary(
      'functionNamePrefix',
      NonEmptyIdSchema,
      props.functionNamePrefix ?? 'winter-fest-',
    );

    super(scope, id, {
      ...props,
      env: {
        account: props.expectedAwsAccountId,
        region,
      },
    });

    this.responseTable = new dynamodb.Table(this, 'ResponseMemoryTable', {
      tableName: `credit-guard-response-${accountAlias}`,
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
      pointInTimeRecoverySpecification: {
        pointInTimeRecoveryEnabled: true,
      },
      timeToLiveAttribute: 'ttlEpochSeconds',
      removalPolicy: RemovalPolicy.DESTROY,
    });

    this.responseTable.addGlobalSecondaryIndex({
      indexName: 'ByTargetOperationIndex',
      partitionKey: { name: 'targetKey', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'createdAtUtc', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    this.investigatorRole = new iam.Role(this, 'InvestigatorReadOnlyRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description:
        'Read-only Strands/deterministic investigator role (zero write execution permissions).',
    });

    this.investigatorRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'InvestigatorReadOnlyTelemetryAndConfig',
        effect: iam.Effect.ALLOW,
        actions: [...READ_ONLY_INVESTIGATOR_ACTIONS],
        resources: ['*'],
        conditions: {
          StringEquals: {
            'aws:RequestedRegion': region,
            'aws:PrincipalAccount': props.expectedAwsAccountId,
          },
        },
      }),
    );

    this.investigatorRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'DenyAllMutatingActionsOnInvestigator',
        effect: iam.Effect.DENY,
        actions: [
          'lambda:PutFunctionConcurrency',
          'lambda:DeleteFunctionConcurrency',
          'lambda:DeleteFunction',
          'ec2:StopInstances',
          'ec2:StartInstances',
          'ec2:TerminateInstances',
          'iam:*',
        ],
        resources: ['*'],
      }),
    );

    this.executorRole = new iam.Role(this, 'ScopedLambdaExecutorRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description:
        'Separate policy-checked executor role scoped exclusively to opted-in Lambda concurrency mutations.',
    });

    const scopedLambdaResourceArn = `arn:aws:lambda:${region}:${props.expectedAwsAccountId}:function:${functionPrefix}*`;

    this.executorRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ScopedLambdaConcurrencyWriteAndVerify',
        effect: iam.Effect.ALLOW,
        actions: [...SCOPED_EXECUTOR_LAMBDA_WRITE_ACTIONS],
        resources: [scopedLambdaResourceArn],
        conditions: {
          StringEquals: {
            'aws:RequestedRegion': region,
            'aws:PrincipalAccount': props.expectedAwsAccountId,
          },
        },
      }),
    );

    this.executorRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'StsCallerIdentityForWriteExecutor',
        effect: iam.Effect.ALLOW,
        actions: ['sts:GetCallerIdentity'],
        resources: ['*'],
        conditions: {
          StringEquals: {
            'aws:PrincipalAccount': props.expectedAwsAccountId,
          },
        },
      }),
    );

    this.executorRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadAndCheckResponseMemory',
        effect: iam.Effect.ALLOW,
        actions: ['dynamodb:GetItem', 'dynamodb:ConditionCheckItem', 'dynamodb:Query'],
        resources: [this.responseTable.tableArn],
      }),
    );
    this.executorRole.addToPolicy(new iam.PolicyStatement({
      sid: 'WriteResponseRecords',
      actions: ['dynamodb:PutItem'],
      resources: [this.responseTable.tableArn],
      conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [
        'PROPOSAL#*', 'UNDO#*', 'OUTBOX#*', 'OUTBOXITEM#*', 'OP#*',
        'IDEMPOTENCY#*', 'TARGET#*', 'EXECUTION#*', 'CALLBACK#*', 'AUDIT',
      ] } },
    }));

    this.executorRole.addToPolicy(new iam.PolicyStatement({
      sid: 'DeletePrivateCallbackDigest',
      actions: ['dynamodb:DeleteItem'],
      resources: [this.responseTable.tableArn],
      conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['CALLBACK#*'] } },
    }));

    this.executorRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'DenyDestructiveOrIamEscalation',
        effect: iam.Effect.DENY,
        actions: ['lambda:DeleteFunction', 'ec2:*', 'iam:*', 'rds:DeleteDBInstance'],
        resources: ['*'],
      }),
    );

    const stateMachineLogs = new logs.LogGroup(this, 'S02WorkflowLogGroup', {
      logGroupName: `/aws/vendedlogs/states/credit-guard-s02-${accountAlias}`,
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const aslDefinition = buildS02ApprovalStateMachineDefinition({
      consumeApprovalArn: `arn:aws:lambda:${region}:${props.expectedAwsAccountId}:function:credit-guard-s02-consume-${accountAlias}`,
      executeActionArn: `arn:aws:lambda:${region}:${props.expectedAwsAccountId}:function:credit-guard-s02-execute-${accountAlias}`,
      recoverAmbiguousArn: `arn:aws:lambda:${region}:${props.expectedAwsAccountId}:function:credit-guard-s02-recover-${accountAlias}`,
      verifyFollowUpArn: `arn:aws:lambda:${region}:${props.expectedAwsAccountId}:function:credit-guard-s02-verify-${accountAlias}`,
      undoActionArn: `arn:aws:lambda:${region}:${props.expectedAwsAccountId}:function:credit-guard-s02-undo-${accountAlias}`,
    });

    const workflowRole = new iam.Role(this, 'S02StateMachineRole', {
      assumedBy: new iam.ServicePrincipal(`states.${region}.amazonaws.com`),
    });
    workflowRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'InvokeScopedS02WorkflowHandlers',
        effect: iam.Effect.ALLOW,
        actions: ['lambda:InvokeFunction'],
        resources: [
          `arn:aws:lambda:${region}:${props.expectedAwsAccountId}:function:credit-guard-s02-*-${accountAlias}`,
        ],
      }),
    );

    this.stateMachine = new sfn.StateMachine(this, 'S02ResponseStateMachine', {
      stateMachineName: `credit-guard-s02-response-${accountAlias}`,
      stateMachineType: sfn.StateMachineType.STANDARD,
      definitionBody: sfn.DefinitionBody.fromString(JSON.stringify(aslDefinition)),
      timeout: Duration.hours(26),
      role: workflowRole,
      logs: {
        destination: stateMachineLogs,
        level: sfn.LogLevel.ALL,
        includeExecutionData: false,
      },
    });

    new CfnOutput(this, 'ResponseTableName', {
      value: this.responseTable.tableName,
    });
    new CfnOutput(this, 'S02StateMachineArn', {
      value: this.stateMachine.stateMachineArn,
    });
    new CfnOutput(this, 'InvestigatorRoleName', {
      value: this.investigatorRole.roleName,
    });
    new CfnOutput(this, 'ExecutorRoleName', {
      value: this.executorRole.roleName,
    });
  }
}

export function synthCreditGuardS02ResponseTemplate(params: {
  readonly accountAlias: string;
  readonly expectedAwsAccountId: string;
  readonly region: string;
  readonly functionNamePrefix?: string;
  readonly stackName?: string;
}): Record<string, unknown> {
  const app = new App({ analyticsReporting: false });
  const stackName = params.stackName ?? 'CreditGuardS02ResponseStack';
  new CreditGuardS02ResponseStack(app, stackName, {
    accountAlias: params.accountAlias,
    expectedAwsAccountId: params.expectedAwsAccountId,
    region: params.region,
    functionNamePrefix: params.functionNamePrefix,
  });
  const assembly = app.synth();
  const artifact = assembly.getStackByName(stackName);
  return artifact.template as Record<string, unknown>;
}
