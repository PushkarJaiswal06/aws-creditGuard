import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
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
  Names,
  Duration,
  RemovalPolicy,
  Stack,
  type StackProps,
  aws_apigatewayv2 as apigwv2,
  aws_apigatewayv2_authorizers as apigwv2Authorizers,
  aws_apigatewayv2_integrations as apigwv2Integrations,
  aws_cognito as cognito,
  aws_dynamodb as dynamodb,
  aws_events as events,
  aws_events_targets as targets,
  aws_iam as iam,
  aws_lambda as lambda,
  aws_logs as logs,
  aws_sns as sns,
  aws_sns_subscriptions as snsSubscriptions,
  aws_stepfunctions as sfn,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';

export interface CreditGuardS02ResponseStackProps extends StackProps {
  readonly accountAlias: string;
  readonly expectedAwsAccountId: string;
  readonly region: string;
  readonly targetFunctionName?: string;
  /**
   * Opted-in Lambda functions the executor may cap (exact names, no wildcards).
   * Defaults to the single target. Guard functions are always denied.
   */
  readonly actionableFunctionNames?: readonly string[];
  readonly jwtIssuer?: string;
  readonly jwtAudience?: string | readonly string[];
  readonly retryScheduleMinutes?: number;
  readonly investigationScheduleMinutes?: number;
  readonly bedrockModelId?: string;
  readonly operatorEmail?: string;
  readonly dashboardBaseUrl?: string;
  readonly investigationScheduleEnabled?: boolean;
  readonly enableManagedLogin?: boolean;
  /** Extra Cognito callback/logout URLs for a hosted operator console (https only). */
  readonly consoleUrls?: readonly string[];
  /**
   * EC2 forgotten-instance detection plus Stop/Start-with-undo (owner decision Dec 20).
   * Stop/Start are allowed only on instances tagged credit-guard:opt-in=true and are
   * denied on credit-guard:protected=true; every other mutating EC2 action stays denied.
   */
  readonly enableEc2Response?: boolean;
  /** Optional idle-age threshold override for EC2 proposals (seconds, >= 900). */
  readonly ec2MinRunningAgeSeconds?: number;
}

/** Mutating EC2 actions the executor can never call, even with EC2 response enabled. */
export const EXECUTOR_DENIED_EC2_ACTIONS = [
  'ec2:TerminateInstances',
  'ec2:RunInstances',
  'ec2:RebootInstances',
  'ec2:Modify*',
  'ec2:Delete*',
  'ec2:Create*',
  'ec2:Attach*',
  'ec2:Detach*',
  'ec2:Associate*',
  'ec2:Disassociate*',
  'ec2:Authorize*',
  'ec2:Revoke*',
  'ec2:Replace*',
  'ec2:Allocate*',
  'ec2:Release*',
  'ec2:Request*',
  'ec2:Purchase*',
  'ec2:Import*',
  'ec2:Export*',
  'ec2:Enable*',
  'ec2:Disable*',
  'ec2:Register*',
  'ec2:Deregister*',
  'ec2:Reset*',
  'ec2:Copy*',
  'ec2:Cancel*',
  'ec2:Accept*',
  'ec2:Send*',
  'ec2:Monitor*',
  'ec2:Unmonitor*',
  'ec2:GetPasswordData',
  'ec2:GetConsole*',
] as const;

export const EC2_READ_ONLY_DISCOVERY_ACTIONS = [
  'ec2:DescribeInstances',
  'ec2:DescribeInstanceAttribute',
  'ec2:DescribeVolumes',
] as const;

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
  // Fresh A01 tag gate: the executor re-reads credit-guard:protected / opt-in before every write.
  'lambda:ListTags',
] as const;

export function resolveS02WorkersAssetDir(): string {
  const dir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../services/response/dist/lambda-s02-workers',
  );
  if (!fs.existsSync(path.join(dir, 'index.js'))) {
    throw new Error(
      `Packaged S02 response workers bundle missing at ${dir}. Run "pnpm build" before synthesizing CDK.`,
    );
  }
  return dir;
}

export class CreditGuardS02ResponseStack extends Stack {
  public readonly responseTable: dynamodb.Table;
  public readonly investigatorRole: iam.Role;
  public readonly approvalCallbackRole: iam.Role;
  public readonly controlPlaneAdminRole: iam.Role;
  public readonly readOnlyWorkerRole: iam.Role;
  public readonly executorRole: iam.Role;
  public readonly initCallbackFunction: lambda.Function;
  public readonly approvalEndpointFunction: lambda.Function;
  /** Writes guardrail (INTENT#) and display-settings (SETTINGS#) changes for the console. */
  public readonly operatorWriteFunction: lambda.Function;
  public readonly operatorWriteRole: iam.Role;
  public readonly retryOutboxFunction: lambda.Function;
  public readonly consumeAndLockFunction: lambda.Function;
  public readonly executeCapFunction: lambda.Function;
  public readonly recoverAmbiguousFunction: lambda.Function;
  public readonly verifyFollowUpFunction: lambda.Function;
  public readonly executeUndoFunction: lambda.Function;
  public readonly scheduledInvestigatorFunction: lambda.Function;
  public readonly approvalApi: apigwv2.HttpApi;
  public readonly outboxRetryRule: events.Rule;
  public readonly scheduledInvestigationRule: events.Rule;
  public readonly notificationTopic?: sns.Topic;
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
    const targetFunctionName = parseWithBoundary(
      'targetFunctionName',
      NonEmptyIdSchema,
      props.targetFunctionName ?? 'winter-fest-rehearsal-clip-processor',
    );
    const actionableFunctionNames = [...new Set([targetFunctionName, ...(props.actionableFunctionNames ?? [])])];
    for (const name of actionableFunctionNames) {
      if (!/^[A-Za-z0-9-_]{1,64}$/.test(name) || /^CreditGuardS02/i.test(name)) {
        throw new ContractValidationError(
          'INVALID_CONTRACT',
          'CreditGuardS02ResponseStackProps',
          'actionableFunctionNames must be exact Lambda names outside the Guard',
          [{ path: 'actionableFunctionNames', message: `Rejected ${name}` }],
        );
      }
    }
    if (actionableFunctionNames.length > 20) {
      throw new ContractValidationError('INVALID_CONTRACT', 'CreditGuardS02ResponseStackProps',
        'At most 20 actionable functions', [{ path: 'actionableFunctionNames', message: 'Too many' }]);
    }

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

    // 1. Read-Only Investigator Role (zero write execution permissions)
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
        sid: 'InvestigatorReadOnlyIncidentMemory',
        effect: iam.Effect.ALLOW,
        actions: ['dynamodb:GetItem', 'dynamodb:Query', 'dynamodb:ConditionCheckItem'],
        resources: [this.responseTable.tableArn],
        conditions: {
          'ForAllValues:StringLike': {
            'dynamodb:LeadingKeys': [
              'CONTROL#*',
              'INTENT#*',
              'FLEET#*',
              'FUNDING#*',
              'POLICY#*',
              'INCIDENT#*',
              'INVESTIGATION#*',
              'WAKE#*',
              'TELEMETRY#*',
              'QUEUE#*',
              'PRICE#*',
              'AUDIT',
              'OP#*',
              'TARGET#*',
            ],
          },
        },
      }),
    );
    const scopedStateMachineArn = `arn:aws:states:${region}:${props.expectedAwsAccountId}:stateMachine:credit-guard-s02-response-${accountAlias}`;
    const scopedExecutionArnPrefix = `arn:aws:states:${region}:${props.expectedAwsAccountId}:execution:credit-guard-s02-response-${accountAlias}:*`;

    this.investigatorRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'InvestigatorWriteRevisionsWakeLeasesAndAudit',
        effect: iam.Effect.ALLOW,
        actions: ['dynamodb:PutItem'],
        resources: [this.responseTable.tableArn],
        conditions: {
          'ForAllValues:StringLike': {
            'dynamodb:LeadingKeys': ['INCIDENT#*', 'INVESTIGATION#*', 'WAKE#*', 'TELEMETRY#*', 'AUDIT'],
          },
        },
      }),
    );
    this.investigatorRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'InvestigatorStartApprovalWorkflowOnly',
        effect: iam.Effect.ALLOW,
        actions: ['states:StartExecution'],
        resources: [scopedStateMachineArn],
      }),
    );
    this.investigatorRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'InvestigatorDescribeScopedExecution',
        effect: iam.Effect.ALLOW,
        actions: ['states:DescribeExecution'],
        resources: [scopedExecutionArnPrefix],
      }),
    );
    if (props.bedrockModelId) {
      this.investigatorRole.addToPolicy(
        new iam.PolicyStatement({
          sid: 'InvestigatorScopedBedrockInvoke',
          effect: iam.Effect.ALLOW,
          actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
          resources: [`arn:aws:bedrock:${region}::foundation-model/${props.bedrockModelId}`],
        }),
      );
    }
    // Live Free-plan credit balance for every sweep (read-only; the API has no resource ARNs).
    this.investigatorRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'InvestigatorFreePlanStateRead',
        effect: iam.Effect.ALLOW,
        actions: ['freetier:GetAccountPlanState'],
        resources: ['*'],
      }),
    );
    this.investigatorRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'DenyCallbackTokenAccessOnInvestigator',
        effect: iam.Effect.DENY,
        actions: ['dynamodb:*'],
        resources: [this.responseTable.tableArn],
        conditions: {
          'ForAnyValue:StringLike': {
            'dynamodb:LeadingKeys': ['CALLBACK#*'],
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

    // 2. Separate Control-Plane Admin Role (exclusive writer for CONTROL#, INTENT#, ACTOR#, POLICY#, INCIDENT#)
    this.controlPlaneAdminRole = new iam.Role(this, 'ControlPlanePolicyAdminRole', {
      assumedBy: new iam.AccountPrincipal(props.expectedAwsAccountId),
      description:
        'Separately permissioned control-plane identity, intent, and standing-policy administration role.',
    });
    this.controlPlaneAdminRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ManageControlIntentActorAndPolicyPartitions',
        effect: iam.Effect.ALLOW,
        actions: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:ConditionCheckItem'],
        resources: [this.responseTable.tableArn],
        conditions: {
          'ForAllValues:StringLike': {
            'dynamodb:LeadingKeys': ['CONTROL#*', 'INTENT#*', 'FLEET#*', 'ACTOR#*', 'POLICY#*', 'PRICE#*', 'FUNDING#*', 'INCIDENT#*'],
          },
        },
      }),
    );
    this.controlPlaneAdminRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'DenyCallbackTokenAccessOnControlPlaneAdmin',
        effect: iam.Effect.DENY,
        actions: ['dynamodb:*'],
        resources: [this.responseTable.tableArn],
        conditions: {
          'ForAnyValue:StringLike': {
            'dynamodb:LeadingKeys': ['CALLBACK#*'],
          },
        },
      }),
    );

    // 3. Authenticated Approval & Callback Role (PROPOSAL#, UNDO#, OUTBOX#, CALLBACK#, states:SendTaskSuccess/Failure)
    this.approvalCallbackRole = new iam.Role(this, 'ApprovalCallbackRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description:
        'Server-side authenticated approval endpoint & callback role (never writes executor concurrency or control plane).',
    });
    this.approvalCallbackRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadControlsAndActorAndWriteApprovals',
        effect: iam.Effect.ALLOW,
        actions: ['dynamodb:GetItem', 'dynamodb:ConditionCheckItem', 'dynamodb:Query'],
        resources: [this.responseTable.tableArn],
      }),
    );
    this.approvalCallbackRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'WriteApprovalAndOutboxPartitions',
        effect: iam.Effect.ALLOW,
        actions: ['dynamodb:PutItem'],
        resources: [this.responseTable.tableArn],
        conditions: {
          'ForAllValues:StringLike': {
            'dynamodb:LeadingKeys': ['PROPOSAL#*', 'UNDO#*', 'OUTBOX#*', 'OUTBOXITEM#*', 'OUTBOX_PENDING', 'EXECUTION#*', 'CALLBACK#*', 'AUDIT'],
          },
        },
      }),
    );
    this.approvalCallbackRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'DeletePrivateCallbackTokensOnConsume',
        effect: iam.Effect.ALLOW,
        actions: ['dynamodb:DeleteItem'],
        resources: [this.responseTable.tableArn],
        conditions: {
          'ForAllValues:StringLike': {
            'dynamodb:LeadingKeys': ['CALLBACK#*', 'OUTBOX_PENDING'],
          },
        },
      }),
    );
    this.approvalCallbackRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'StsCallerIdentityForCallbackClient',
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
    // AWS Step Functions documents SendTaskSuccess and SendTaskFailure as having no
    // resource type, so IAM requires Resource: '*' in a dedicated callback-only statement.
    // Execution history reads remain strictly scoped to this workflow's ARNs.
    this.approvalCallbackRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'SendStepFunctionsTaskCallbacks',
        effect: iam.Effect.ALLOW,
        actions: ['states:SendTaskSuccess', 'states:SendTaskFailure'],
        resources: ['*'],
      }),
    );
    this.approvalCallbackRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadScopedStepFunctionsExecutionHistory',
        effect: iam.Effect.ALLOW,
        actions: ['states:GetExecutionHistory', 'states:DescribeExecution'],
        resources: [scopedStateMachineArn, scopedExecutionArnPrefix],
      }),
    );
    this.approvalCallbackRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'DenyWorkloadMutationOnApprovalRole',
        effect: iam.Effect.DENY,
        actions: ['lambda:PutFunctionConcurrency', 'lambda:DeleteFunctionConcurrency', 'iam:*'],
        resources: ['*'],
      }),
    );

    // 4. Read-Only Verify & Recover Worker Role
    this.readOnlyWorkerRole = new iam.Role(this, 'ReadOnlyRecoveryAndVerifyWorkerRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description:
        'Read-only Step Functions worker role for ambiguous-write read-back recovery and backlog verification.',
    });
    const scopedLambdaResourceArn = `arn:aws:lambda:${region}:${props.expectedAwsAccountId}:function:${targetFunctionName}`;
    const actionableLambdaArns = actionableFunctionNames.map(
      (name) => `arn:aws:lambda:${region}:${props.expectedAwsAccountId}:function:${name}`,
    );
    this.readOnlyWorkerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadTargetLambdaStateAndTelemetry',
        effect: iam.Effect.ALLOW,
        actions: [...READ_ONLY_INVESTIGATOR_ACTIONS, 'sts:GetCallerIdentity'],
        resources: ['*'],
        conditions: {
          StringEquals: {
            'aws:RequestedRegion': region,
            'aws:PrincipalAccount': props.expectedAwsAccountId,
          },
        },
      }),
    );
    this.readOnlyWorkerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadScopedQueueAttributesForBacklogVerification',
        effect: iam.Effect.ALLOW,
        actions: ['sqs:GetQueueAttributes'],
        resources: [`arn:aws:sqs:${region}:${props.expectedAwsAccountId}:*`],
        conditions: {
          StringEquals: {
            'aws:RequestedRegion': region,
            'aws:PrincipalAccount': props.expectedAwsAccountId,
          },
        },
      }),
    );
    this.readOnlyWorkerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadTrustedPriceAndIntentPartitions',
        effect: iam.Effect.ALLOW,
        actions: ['dynamodb:GetItem', 'dynamodb:ConditionCheckItem', 'dynamodb:Query'],
        resources: [this.responseTable.tableArn],
        conditions: {
          'ForAllValues:StringLike': {
            'dynamodb:LeadingKeys': ['PRICE#*', 'INTENT#*'],
          },
        },
      }),
    );
    this.readOnlyWorkerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'UpdateRecoveryOperationAndAuditRecords',
        effect: iam.Effect.ALLOW,
        actions: ['dynamodb:GetItem', 'dynamodb:ConditionCheckItem', 'dynamodb:Query', 'dynamodb:PutItem'],
        resources: [this.responseTable.tableArn],
        conditions: {
          'ForAllValues:StringLike': {
            'dynamodb:LeadingKeys': ['OP#*', 'TARGET#*', 'AUDIT', 'EXECUTION#*', 'TELEMETRY#*', 'QUEUE#*'],
          },
        },
      }),
    );
    this.readOnlyWorkerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'DenyCallbackTokenAccessOnReadOnlyWorker',
        effect: iam.Effect.DENY,
        actions: ['dynamodb:*'],
        resources: [this.responseTable.tableArn],
        conditions: {
          'ForAnyValue:StringLike': {
            'dynamodb:LeadingKeys': ['CALLBACK#*'],
          },
        },
      }),
    );

    // 5. Separate Policy-Checked Executor Role (exact target ARN, zero retries, mutations off by default)
    this.executorRole = new iam.Role(this, 'ScopedLambdaExecutorRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description:
        'Separate policy-checked executor role scoped exclusively to the authorized target Lambda.',
    });
    this.executorRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ScopedLambdaConcurrencyWriteAndVerify',
        effect: iam.Effect.ALLOW,
        actions: [...SCOPED_EXECUTOR_LAMBDA_WRITE_ACTIONS],
        resources: actionableLambdaArns,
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
        conditions: {
          'ForAllValues:StringLike': {
            'dynamodb:LeadingKeys': [
              'CONTROL#*',
              'INTENT#*',
              'ACTOR#*',
              'POLICY#*',
              'PROPOSAL#*',
              'UNDO#*',
              'OUTBOX#*',
              'OUTBOXITEM#*',
              'OP#*',
              'IDEMPOTENCY#*',
              'TARGET#*',
              'EXECUTION#*',
              'AUDIT',
            ],
          },
        },
      }),
    );
    this.executorRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'DenyCallbackTokenAccessOnExecutor',
        effect: iam.Effect.DENY,
        actions: ['dynamodb:*'],
        resources: [this.responseTable.tableArn],
        conditions: {
          'ForAnyValue:StringLike': {
            'dynamodb:LeadingKeys': ['CALLBACK#*'],
          },
        },
      }),
    );
    this.executorRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'WriteResponseRecords',
        actions: ['dynamodb:PutItem'],
        resources: [this.responseTable.tableArn],
        conditions: {
          'ForAllValues:StringLike': {
            'dynamodb:LeadingKeys': [
              'PROPOSAL#*',
              'UNDO#*',
              'OUTBOX#*',
              'OUTBOXITEM#*',
              'OP#*',
              'IDEMPOTENCY#*',
              'TARGET#*',
              'EXECUTION#*',
              'CALLBACK#*',
              'AUDIT',
            ],
          },
        },
      }),
    );
    this.executorRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'DeletePrivateCallbackDigest',
        actions: ['dynamodb:DeleteItem'],
        resources: [this.responseTable.tableArn],
        conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['CALLBACK#*'] } },
      }),
    );
    const ec2Enabled = props.enableEc2Response === true;
    this.executorRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'DenyDestructiveOrIamEscalation',
        effect: iam.Effect.DENY,
        actions: ec2Enabled
          ? ['lambda:DeleteFunction', ...EXECUTOR_DENIED_EC2_ACTIONS, 'iam:*', 'rds:DeleteDBInstance']
          : ['lambda:DeleteFunction', 'ec2:*', 'iam:*', 'rds:DeleteDBInstance'],
        resources: ['*'],
      }),
    );
    const instanceArnPattern = `arn:aws:ec2:${region}:${props.expectedAwsAccountId}:instance/*`;
    if (ec2Enabled) {
      this.executorRole.addToPolicy(
        new iam.PolicyStatement({
          sid: 'StopStartOnlyOptedInInstances',
          effect: iam.Effect.ALLOW,
          actions: ['ec2:StopInstances', 'ec2:StartInstances'],
          resources: [instanceArnPattern],
          conditions: {
            StringEquals: {
              'aws:ResourceTag/credit-guard:opt-in': 'true',
              'aws:RequestedRegion': region,
            },
          },
        }),
      );
      this.executorRole.addToPolicy(
        new iam.PolicyStatement({
          sid: 'DenyStopStartOnProtectedInstances',
          effect: iam.Effect.DENY,
          actions: ['ec2:StopInstances', 'ec2:StartInstances'],
          resources: ['*'],
          conditions: {
            StringEqualsIgnoreCase: { 'aws:ResourceTag/credit-guard:protected': 'true' },
          },
        }),
      );
      this.executorRole.addToPolicy(
        new iam.PolicyStatement({
          sid: 'ExecutorEc2ReadBack',
          effect: iam.Effect.ALLOW,
          actions: [...EC2_READ_ONLY_DISCOVERY_ACTIONS],
          resources: ['*'],
          conditions: { StringEquals: { 'aws:RequestedRegion': region } },
        }),
      );
      this.executorRole.addToPolicy(
        new iam.PolicyStatement({
          sid: 'ExecutorEc2CaseMemory',
          effect: iam.Effect.ALLOW,
          actions: ['dynamodb:GetItem', 'dynamodb:Query', 'dynamodb:PutItem', 'dynamodb:ConditionCheckItem'],
          resources: [this.responseTable.tableArn],
          conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['EC2#*'] } },
        }),
      );
      this.investigatorRole.addToPolicy(
        new iam.PolicyStatement({
          sid: 'InvestigatorEc2ReadOnlyDiscovery',
          effect: iam.Effect.ALLOW,
          actions: [...EC2_READ_ONLY_DISCOVERY_ACTIONS],
          resources: ['*'],
          conditions: { StringEquals: { 'aws:RequestedRegion': region } },
        }),
      );
      this.investigatorRole.addToPolicy(
        new iam.PolicyStatement({
          sid: 'InvestigatorLivePriceListRead',
          effect: iam.Effect.ALLOW,
          actions: ['pricing:GetProducts'],
          resources: ['*'],
        }),
      );
      this.investigatorRole.addToPolicy(
        new iam.PolicyStatement({
          sid: 'InvestigatorEc2CaseMemory',
          effect: iam.Effect.ALLOW,
          actions: ['dynamodb:GetItem', 'dynamodb:Query', 'dynamodb:PutItem', 'dynamodb:ConditionCheckItem'],
          resources: [this.responseTable.tableArn],
          conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['EC2#*'] } },
        }),
      );
      this.approvalCallbackRole.addToPolicy(
        new iam.PolicyStatement({
          sid: 'ApprovalEc2CaseMemory',
          effect: iam.Effect.ALLOW,
          actions: ['dynamodb:PutItem'],
          resources: [this.responseTable.tableArn],
          conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['EC2#*'] } },
        }),
      );
    }
    // Alert-only Bedrock token spend: SEARCH over AWS/Bedrock metrics (needs ListMetrics)
    // and its own BEDROCK# memory. No permission touches any Bedrock or workload resource.
    this.investigatorRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'InvestigatorBedrockSpendMetrics',
        effect: iam.Effect.ALLOW,
        actions: ['cloudwatch:ListMetrics'],
        resources: ['*'],
        conditions: { StringEquals: { 'aws:RequestedRegion': region } },
      }),
    );
    this.investigatorRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'InvestigatorBedrockSpendMemory',
        effect: iam.Effect.ALLOW,
        actions: ['dynamodb:GetItem', 'dynamodb:Query', 'dynamodb:PutItem'],
        resources: [this.responseTable.tableArn],
        conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['BEDROCK#*'] } },
      }),
    );
    this.executorRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'DenyMutatingGuardOwnFunctions',
        effect: iam.Effect.DENY,
        actions: ['lambda:PutFunctionConcurrency', 'lambda:DeleteFunctionConcurrency'],
        resources: [`arn:aws:lambda:${region}:${props.expectedAwsAccountId}:function:CreditGuardS02*`],
      }),
    );
    // Belt and braces for the app-level tag gate: IAM itself refuses writes to a function the
    // owner tagged credit-guard:protected=true, even if it is on the actionable list.
    this.executorRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'DenyMutatingProtectedTaggedFunctions',
        effect: iam.Effect.DENY,
        actions: ['lambda:PutFunctionConcurrency', 'lambda:DeleteFunctionConcurrency'],
        resources: ['*'],
        conditions: { StringEqualsIgnoreCase: { 'aws:ResourceTag/credit-guard:protected': 'true' } },
      }),
    );

    const workerCode = lambda.Code.fromAsset(resolveS02WorkersAssetDir());
    const baseWorkerEnv = {
      CREDIT_GUARD_ACCOUNT_ALIAS: accountAlias,
      CREDIT_GUARD_EXPECTED_ACCOUNT_ID: props.expectedAwsAccountId,
      CREDIT_GUARD_REGION: region,
      CREDIT_GUARD_RESPONSE_TABLE: this.responseTable.tableName,
      CREDIT_GUARD_MUTATIONS_ENABLED: 'false',
      CREDIT_GUARD_ALLOWED_MUTATION_ARN: actionableLambdaArns.join(','),
      CREDIT_GUARD_MUTATIONS_ARMED_AT_UTC: '1970-01-01T00:00:00Z',
      CREDIT_GUARD_MUTATIONS_ARMED_UNTIL_UTC: '1970-01-01T00:00:00Z',
    };

    const makeWorkerFn = (
      constructId: string,
      handlerName: string,
      role: iam.Role,
      description: string,
      timeoutSeconds = 15,
      extraEnv: Record<string, string> = {},
    ) => {
      // Each worker writes only to its own short-retention log group. The
      // workers load a ~9 MB bundle plus the Cedar WASM engine, which exhausts
      // the 128 MB default (observed live: 127/128 MB, 30 s timeout).
      const logGroup = new logs.LogGroup(this, `${constructId}Logs`, {
        logGroupName: `/aws/lambda/CreditGuardS02-${accountAlias}-${constructId}`,
        retention: logs.RetentionDays.ONE_WEEK,
        removalPolicy: RemovalPolicy.DESTROY,
      });
      logGroup.grantWrite(role);
      return new lambda.Function(this, constructId, {
        runtime: lambda.Runtime.NODEJS_22_X,
        architecture: lambda.Architecture.ARM_64,
        handler: `index.${handlerName}`,
        role,
        code: workerCode,
        memorySize: 512,
        logGroup,
        timeout: Duration.seconds(timeoutSeconds),
        environment: {
          ...baseWorkerEnv,
          ...extraEnv,
        },
        description,
      });
    };

    // Identity provider / JWT configuration for authenticated approval HTTP API
    let resolvedIssuer = props.jwtIssuer;
    let resolvedAudiences = props.jwtAudience
      ? Array.isArray(props.jwtAudience)
        ? [...props.jwtAudience]
        : [props.jwtAudience]
      : undefined;

    let resolvedCognitoUserPoolId: string | undefined;
    let resolvedCognitoUserPoolArn: string | undefined;

    if (!resolvedIssuer) {
      const consoleUrls = (props.consoleUrls ?? []).map((u) => {
        if (!/^https:\/\/[a-z0-9.-]+\/$/.test(u)) {
          throw new Error(`consoleUrls entries must be https origins ending in '/': ${u}`);
        }
        return u;
      });
      const operatorPool = new cognito.UserPool(this, 'OperatorIdentityPool', {
        userPoolName: `credit-guard-operators-${accountAlias}`,
        mfa: cognito.Mfa.REQUIRED,
        mfaSecondFactor: { sms: false, otp: true },
        signInAliases: { email: true },
        removalPolicy: RemovalPolicy.DESTROY,
      });
      resolvedCognitoUserPoolId = operatorPool.userPoolId;
      resolvedCognitoUserPoolArn = operatorPool.userPoolArn;
      const operatorClient = operatorPool.addClient('OperatorApiClient', {
        authFlows: { userSrp: true },
        generateSecret: false,
        ...(props.enableManagedLogin
          ? {
              oAuth: {
                flows: { authorizationCodeGrant: true, implicitCodeGrant: false },
                scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL, cognito.OAuthScope.PROFILE],
                callbackUrls: ['http://localhost:4174/', ...consoleUrls],
                logoutUrls: ['http://localhost:4174/', ...consoleUrls],
              },
            }
          : { disableOAuth: true }),
      });
      if (props.enableManagedLogin) {
        const suffix = createHash('sha256').update(`${props.expectedAwsAccountId}:${region}:${accountAlias}`).digest('hex').slice(0, 16);
        const domain = operatorPool.addDomain('OperatorLoginDomain', {
          cognitoDomain: { domainPrefix: `credit-guard-${suffix}` },
        });
        for (const [id, groupName] of [
          ['ApproverGroup', 'credit-guard:approver'],
          ['UndoOperatorGroup', 'credit-guard:undo-operator'],
        ] as const) {
          new cognito.CfnUserPoolGroup(this, id, { groupName, userPoolId: operatorPool.userPoolId });
        }
        new CfnOutput(this, 'OperatorUserPoolId', { value: operatorPool.userPoolId });
        new CfnOutput(this, 'OperatorClientId', { value: operatorClient.userPoolClientId });
        new CfnOutput(this, 'OperatorIssuer', { value: operatorPool.userPoolProviderUrl });
        new CfnOutput(this, 'OperatorLoginDomainUrl', { value: domain.baseUrl() });
      }
      resolvedIssuer = operatorPool.userPoolProviderUrl;
      resolvedAudiences = resolvedAudiences ?? [operatorClient.userPoolClientId];
    } else {
      const issuerPrefix = `https://cognito-idp.${region}.amazonaws.com/`;
      if (resolvedIssuer.startsWith(issuerPrefix)) {
        const parsedPoolId = resolvedIssuer.slice(issuerPrefix.length);
        if (
          parsedPoolId.startsWith(`${region}_`) &&
          /^[a-z0-9-]+_[A-Za-z0-9]+$/.test(parsedPoolId)
        ) {
          resolvedCognitoUserPoolId = parsedPoolId;
          resolvedCognitoUserPoolArn = `arn:aws:cognito-idp:${region}:${props.expectedAwsAccountId}:userpool/${parsedPoolId}`;
        }
      }
      if (!resolvedAudiences || resolvedAudiences.length === 0) {
        resolvedAudiences = ['credit-guard-operator-api'];
      }
    }

    if (resolvedCognitoUserPoolArn) {
      // Read-only MFA enrollment lookup scoped to this single Cognito User Pool ARN only.
      this.approvalCallbackRole.addToPolicy(
        new iam.PolicyStatement({
          sid: 'AdminGetUserMfaAssuranceOnOperatorPoolOnly',
          effect: iam.Effect.ALLOW,
          actions: ['cognito-idp:AdminGetUser'],
          resources: [resolvedCognitoUserPoolArn],
        }),
      );
    }

    this.initCallbackFunction = makeWorkerFn(
      'InitCallbackWorker',
      'initCallbackHandler',
      this.approvalCallbackRole,
      'Registers Step Functions waitForTaskToken digest in private DynamoDB vault.',
    );
    this.approvalEndpointFunction = makeWorkerFn(
      'ApprovalEndpointWorker',
      'approvalEndpointHandler',
      this.approvalCallbackRole,
      'Authenticated server-side approval/decline/undo endpoint with outbox callback delivery.',
      15,
      {
        CREDIT_GUARD_AUTH_ISSUER: resolvedIssuer,
        CREDIT_GUARD_AUTH_AUDIENCE: resolvedAudiences[0]!,
        CREDIT_GUARD_TRUST_APIGW_AUTH: 'true',
        ...(resolvedCognitoUserPoolId
          ? { CREDIT_GUARD_COGNITO_USER_POOL_ID: resolvedCognitoUserPoolId }
          : {}),
      },
    );
    // Hosted-console writes (guardrail edits, display settings) run in their own narrow worker.
    // Only the authenticated approval endpoint may invoke it, after JWT + MFA + trusted-actor
    // checks; it re-reads the actor's roles from ACTOR#, accepts only conservative intent
    // changes, and can write nothing but INTENT# and SETTINGS#. The console role stays read-only.
    this.operatorWriteRole = new iam.Role(this, 'OperatorWriteRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: 'Scoped writer for conservative guardrail edits (INTENT#) and operator display settings (SETTINGS#) only.',
    });
    this.operatorWriteRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadActorIntentAndSettings',
        effect: iam.Effect.ALLOW,
        actions: ['dynamodb:GetItem'],
        resources: [this.responseTable.tableArn],
        conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['ACTOR#*', 'INTENT#*', 'SETTINGS#*'] } },
      }),
    );
    this.operatorWriteRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'WriteIntentAndSettingsOnly',
        effect: iam.Effect.ALLOW,
        actions: ['dynamodb:PutItem'],
        resources: [this.responseTable.tableArn],
        conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['INTENT#*', 'SETTINGS#*'] } },
      }),
    );
    this.operatorWriteRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'StsCallerIdentityForScopedStore',
        effect: iam.Effect.ALLOW,
        actions: ['sts:GetCallerIdentity'],
        resources: ['*'],
        conditions: { StringEquals: { 'aws:PrincipalAccount': props.expectedAwsAccountId } },
      }),
    );
    this.operatorWriteRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'DenyWorkloadAndIdentityMutationOnOperatorWriteRole',
        effect: iam.Effect.DENY,
        actions: [
          'lambda:PutFunctionConcurrency',
          'lambda:DeleteFunctionConcurrency',
          'ec2:StopInstances',
          'ec2:StartInstances',
          'states:SendTaskSuccess',
          'states:SendTaskFailure',
          'iam:*',
        ],
        resources: ['*'],
      }),
    );
    this.operatorWriteFunction = makeWorkerFn(
      'OperatorWriteWorker',
      'operatorWriteHandler',
      this.operatorWriteRole,
      'Conservative guardrail edits and operator display settings, invoked only by the approval endpoint.',
      15,
      { CREDIT_GUARD_TARGET_RESOURCE_ID: `lambda:${targetFunctionName}` },
    );
    this.approvalEndpointFunction.addEnvironment('CREDIT_GUARD_OPERATOR_WRITE_FUNCTION', this.operatorWriteFunction.functionName);
    this.approvalCallbackRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'InvokeOperatorWriteWorkerOnly',
        effect: iam.Effect.ALLOW,
        actions: ['lambda:InvokeFunction'],
        resources: [this.operatorWriteFunction.functionArn],
      }),
    );
    this.retryOutboxFunction = makeWorkerFn(
      'RetryOutboxWorker',
      'retryOutboxDeliveryHandler',
      this.approvalCallbackRole,
      'Scheduled outbox retry dispatcher for failed Step Functions callbacks.',
    );

    const jwtAuthorizer = new apigwv2Authorizers.HttpJwtAuthorizer(
      'ApprovalJwtAuthorizer',
      resolvedIssuer,
      {
        jwtAudience: resolvedAudiences,
      },
    );
    this.approvalApi = new apigwv2.HttpApi(this, 'ApprovalHttpApi', {
      apiName: `credit-guard-approval-api-${accountAlias}`,
      createDefaultStage: true,
    });
    this.approvalApi.addRoutes({
      path: '/v1/approvals',
      methods: [apigwv2.HttpMethod.POST],
      authorizer: jwtAuthorizer,
      integration: new apigwv2Integrations.HttpLambdaIntegration(
        'ApprovalEndpointIntegration',
        this.approvalEndpointFunction,
      ),
    });

    const retryMinutes = props.retryScheduleMinutes ?? 1;
    this.outboxRetryRule = new events.Rule(this, 'OutboxRetryScheduleRule', {
      ruleName: `credit-guard-outbox-retry-${accountAlias}`,
      schedule: events.Schedule.rate(Duration.minutes(retryMinutes)),
      description: 'Periodic retry dispatcher for pending Step Functions approval/undo outbox callbacks.',
    });
    this.outboxRetryRule.addTarget(new targets.LambdaFunction(this.retryOutboxFunction));

    this.scheduledInvestigatorFunction = makeWorkerFn(
      'ScheduledInvestigatorWorker',
      'scheduledInvestigatorHandler',
      this.investigatorRole,
      'Scheduled scoped CloudWatch collector, durable incident revision writer, and Strands Bedrock investigator with deterministic fallback.',
      300,
      {
        CREDIT_GUARD_BEDROCK_ENABLED: props.bedrockModelId ? 'true' : 'false',
        CREDIT_GUARD_LIVE_FUNDING: 'true',
        CREDIT_GUARD_TARGET_RESOURCE_ID: `lambda:${targetFunctionName}`,
        CREDIT_GUARD_TARGET_FUNCTION_NAME: targetFunctionName,
        CREDIT_GUARD_SQS_BASE_URL: `https://sqs.${region}.amazonaws.com/${props.expectedAwsAccountId}`,
        CREDIT_GUARD_STATE_MACHINE_ARN: scopedStateMachineArn,
        ...(props.bedrockModelId ? { CREDIT_GUARD_BEDROCK_MODEL_ID: props.bedrockModelId } : {}),
        ...(props.dashboardBaseUrl ? { CREDIT_GUARD_DASHBOARD_URL: props.dashboardBaseUrl } : {}),
      },
    );
    const invMinutes = props.investigationScheduleMinutes ?? 5;
    // Readiness-gated: disabled by default until verified bootstrap configuration completes.
    this.scheduledInvestigationRule = new events.Rule(this, 'ScheduledInvestigationRule', {
      ruleName: `credit-guard-scheduled-investigator-${accountAlias}`,
      enabled: props.investigationScheduleEnabled ?? false,
      schedule: events.Schedule.rate(Duration.minutes(invMinutes)),
      description: 'Scheduled scoped CloudWatch collection and Strands investigation sweep.',
    });
    this.scheduledInvestigationRule.addTarget(
      new targets.LambdaFunction(this.scheduledInvestigatorFunction),
    );
    this.consumeAndLockFunction = makeWorkerFn(
      'ConsumeAndLockWorker',
      'consumeAndLockHandler',
      this.approvalCallbackRole,
      'Validates consumed single-use approval and target lock preconditions.',
    );
    const ec2ExecutorEnv: Record<string, string> = ec2Enabled
      ? {
          CREDIT_GUARD_EC2_ENABLED: 'true',
          CREDIT_GUARD_EC2_ARMED: 'false',
          // The EC2 executor re-reads the brake / dry-run switches from this target's CONTROL#.
          CREDIT_GUARD_TARGET_RESOURCE_ID: `lambda:${targetFunctionName}`,
        }
      : {};
    this.executeCapFunction = makeWorkerFn(
      'ExecuteCapWorker',
      'executeCapHandler',
      this.executorRole,
      'Policy-checked Cedar & scoped Lambda concurrency cap executor (mutations disabled by default).',
      ec2Enabled ? 180 : 15,
      ec2ExecutorEnv,
    );
    this.recoverAmbiguousFunction = makeWorkerFn(
      'RecoverAmbiguousWorker',
      'recoverAmbiguousHandler',
      this.readOnlyWorkerRole,
      'Read-only recovery worker for ambiguous post-dispatch errors.',
    );
    this.verifyFollowUpFunction = makeWorkerFn(
      'VerifyFollowUpWorker',
      'verifyFollowUpHandler',
      this.readOnlyWorkerRole,
      'Verifies post-cap burn reduction, queue health, and post-undo workload recovery.',
      15,
      {
        CREDIT_GUARD_SQS_BASE_URL: `https://sqs.${region}.amazonaws.com/${props.expectedAwsAccountId}`,
      },
    );
    this.executeUndoFunction = makeWorkerFn(
      'ExecuteUndoWorker',
      'executeUndoHandler',
      this.executorRole,
      'Policy-checked explicit undo restoring exact absent/zero/positive Lambda concurrency.',
      ec2Enabled ? 180 : 15,
      ec2ExecutorEnv,
    );
    if (ec2Enabled) {
      this.approvalEndpointFunction.addEnvironment('CREDIT_GUARD_EC2_ENABLED', 'true');
      this.approvalEndpointFunction.addEnvironment('CREDIT_GUARD_EC2_STOP_FUNCTION', this.executeCapFunction.functionName);
      this.approvalEndpointFunction.addEnvironment('CREDIT_GUARD_EC2_START_FUNCTION', this.executeUndoFunction.functionName);
      this.approvalCallbackRole.addToPolicy(
        new iam.PolicyStatement({
          sid: 'ApprovalDispatchEc2ExecutorOnly',
          effect: iam.Effect.ALLOW,
          actions: ['lambda:InvokeFunction'],
          resources: [this.executeCapFunction.functionArn, this.executeUndoFunction.functionArn],
        }),
      );
      this.scheduledInvestigatorFunction.addEnvironment('CREDIT_GUARD_EC2_ENABLED', 'true');
      if (props.ec2MinRunningAgeSeconds !== undefined) {
        if (!Number.isInteger(props.ec2MinRunningAgeSeconds) || props.ec2MinRunningAgeSeconds < 900) {
          throw new Error('ec2MinRunningAgeSeconds must be an integer of at least 900');
        }
        this.scheduledInvestigatorFunction.addEnvironment(
          'CREDIT_GUARD_EC2_MIN_RUNNING_AGE_SECONDS',
          String(props.ec2MinRunningAgeSeconds),
        );
      }
      // Seconds-level inventory updates when an instance starts or stops (read-only single-instance sweep).
      const ec2StateRuleName = `credit-guard-ec2-state-${accountAlias}`;
      const ec2StateRule = new events.Rule(this, 'Ec2StateChangeRule', {
        ruleName: ec2StateRuleName,
        description: 'EC2 instance entered running or stopped: refresh the Credit Guard inventory within seconds.',
        eventPattern: {
          source: ['aws.ec2'],
          detailType: ['EC2 Instance State-change Notification'],
          detail: { state: ['running', 'stopped'] },
        },
      });
      ec2StateRule.addTarget(new targets.LambdaFunction(this.scheduledInvestigatorFunction));
      // Live Dec 20: CloudFormation failed to resolve GetAtt Arn on this rule ("Provided Arn is not
      // in correct format") whenever the worker code changed, rolling the update back. Pin the invoke
      // permission's SourceArn to the same ARN built from the rule name so no GetAtt is needed.
      // aws-events-targets places the permission under the rule, keyed by the handler's unique id.
      const ec2StatePermission = ec2StateRule.node.tryFindChild(
        `AllowEventRule${Names.nodeUniqueId(this.scheduledInvestigatorFunction.node)}`,
      );
      if (!(ec2StatePermission instanceof lambda.CfnPermission)) {
        throw new Error('EC2 state rule invoke permission not found; cannot pin its SourceArn');
      }
      ec2StatePermission.sourceArn = `arn:aws:events:${region}:${props.expectedAwsAccountId}:rule/${ec2StateRuleName}`;
    }

    const stateMachineLogs = new logs.LogGroup(this, 'S02WorkflowLogGroup', {
      logGroupName: `/aws/vendedlogs/states/credit-guard-s02-${accountAlias}`,
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const aslDefinition = buildS02ApprovalStateMachineDefinition({
      initCallbackArn: this.initCallbackFunction.functionArn,
      consumeApprovalArn: this.consumeAndLockFunction.functionArn,
      executeActionArn: this.executeCapFunction.functionArn,
      recoverAmbiguousArn: this.recoverAmbiguousFunction.functionArn,
      verifyFollowUpArn: this.verifyFollowUpFunction.functionArn,
      undoActionArn: this.executeUndoFunction.functionArn,
    });

    const workflowRole = new iam.Role(this, 'S02StateMachineRole', {
      assumedBy: new iam.ServicePrincipal(`states.${region}.amazonaws.com`),
    });
    for (const fn of [
      this.initCallbackFunction,
      this.consumeAndLockFunction,
      this.executeCapFunction,
      this.recoverAmbiguousFunction,
      this.verifyFollowUpFunction,
      this.executeUndoFunction,
    ]) {
      fn.grantInvoke(workflowRole);
    }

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

    if (props.operatorEmail) {
      this.notificationTopic = new sns.Topic(this, 'OperatorNotificationTopic', {
        topicName: `credit-guard-alerts-${accountAlias}`,
        displayName: 'Credit Guard Incident Alerts',
      });
      this.notificationTopic.addSubscription(
        new snsSubscriptions.EmailSubscription(props.operatorEmail),
      );
      this.notificationTopic.grantPublish(this.investigatorRole);
      this.scheduledInvestigatorFunction.addEnvironment(
        'CREDIT_GUARD_OPERATOR_TOPIC_ARN',
        this.notificationTopic.topicArn,
      );
      this.scheduledInvestigatorFunction.addEnvironment(
        'CREDIT_GUARD_APPROVAL_API_URL',
        this.approvalApi.apiEndpoint,
      );
      new CfnOutput(this, 'OperatorNotificationTopicArn', {
        value: this.notificationTopic.topicArn,
      });
    }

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
    new CfnOutput(this, 'ApprovalApiUrl', {
      value: this.approvalApi.apiEndpoint,
    });
    new CfnOutput(this, 'ApprovalCallbackRoleName', {
      value: this.approvalCallbackRole.roleName,
    });
  }
}

export function synthCreditGuardS02ResponseTemplate(params: {
  readonly accountAlias: string;
  readonly expectedAwsAccountId: string;
  readonly region: string;
  readonly targetFunctionName?: string;
  readonly stackName?: string;
  readonly enableEc2Response?: boolean;
  readonly enableManagedLogin?: boolean;
  readonly consoleUrls?: readonly string[];
}): Record<string, unknown> {
  const app = new App({ analyticsReporting: false });
  const stackName = params.stackName ?? 'CreditGuardS02ResponseStack';
  new CreditGuardS02ResponseStack(app, stackName, {
    accountAlias: params.accountAlias,
    expectedAwsAccountId: params.expectedAwsAccountId,
    region: params.region,
    targetFunctionName: params.targetFunctionName,
    ...(params.enableEc2Response ? { enableEc2Response: true } : {}),
    ...(params.enableManagedLogin ? { enableManagedLogin: true } : {}),
    ...(params.consoleUrls ? { consoleUrls: params.consoleUrls } : {}),
  });
  const assembly = app.synth();
  const artifact = assembly.getStackByName(stackName);
  return artifact.template as Record<string, unknown>;
}
