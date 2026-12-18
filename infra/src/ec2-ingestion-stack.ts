import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AccountAliasSchema,
  AwsRegionSchema,
  ContractValidationError,
  parseEc2PriceCatalog,
  type Ec2PriceCatalog,
  parseWithBoundary,
} from '@credit-guard/contracts';
import {
  App,
  BootstraplessSynthesizer,
  CfnOutput,
  Duration,
  RemovalPolicy,
  Stack,
  type StackProps,
  aws_events as events,
  aws_events_targets as targets,
  aws_iam as iam,
  aws_lambda as lambda,
  aws_logs as logs,
  aws_sqs as sqs,
  aws_s3 as s3,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';

function validateIngestionStackProps(props: CreditGuardEc2IngestionStackProps): {
  readonly accountAlias: string;
  readonly expectedAwsAccountId: string;
  readonly region: string;
  readonly maxEventRetries: number;
  readonly dlqRetentionDays: number;
  readonly instanceIds?: readonly string[];
  readonly reserveConcurrency: boolean;
} {
  const accountAlias = parseWithBoundary('accountAlias', AccountAliasSchema, props.accountAlias);
  const region = parseWithBoundary('region', AwsRegionSchema, props.region);
  if (!/^\d{12}$/.test(props.expectedAwsAccountId)) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'CreditGuardEc2IngestionStackProps',
      'expectedAwsAccountId must be a 12-digit AWS account ID',
      [{ path: 'expectedAwsAccountId', message: 'Expected 12-digit AWS account ID' }],
    );
  }
  const maxEventRetries = props.maxEventRetries ?? 2;
  if (!Number.isInteger(maxEventRetries) || maxEventRetries < 0 || maxEventRetries > 5) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'CreditGuardEc2IngestionStackProps',
      'maxEventRetries must be an integer between 0 and 5',
      [{ path: 'maxEventRetries', message: 'Expected integer in [0, 5]' }],
    );
  }
  const dlqRetentionDays = props.dlqRetentionDays ?? 14;
  if (!Number.isInteger(dlqRetentionDays) || dlqRetentionDays < 1 || dlqRetentionDays > 14) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'CreditGuardEc2IngestionStackProps',
      'dlqRetentionDays must be an integer between 1 and 14',
      [{ path: 'dlqRetentionDays', message: 'Expected integer in [1, 14]' }],
    );
  }
  if (props.instanceIds !== undefined && (props.instanceIds.length === 0 || props.instanceIds.some(id => !/^i-[a-f0-9]{8,17}$/.test(id)))) {
    throw new Error('Expected at least one valid EC2 instance ID for scoped ingestion');
  }
  return {
    instanceIds: props.instanceIds,
    reserveConcurrency: props.reserveConcurrency ?? true,
    accountAlias,
    expectedAwsAccountId: props.expectedAwsAccountId,
    region,
    maxEventRetries,
    dlqRetentionDays,
  };
}

export interface CreditGuardEc2IngestionStackProps extends StackProps {
  readonly accountAlias: string;
  readonly expectedAwsAccountId: string;
  readonly region: string;
  readonly maxEventRetries?: number;
  readonly dlqRetentionDays?: number;
  readonly instanceIds?: readonly string[];
  readonly reserveConcurrency?: boolean;
  readonly livePriceCatalog?: Ec2PriceCatalog;
  readonly publishedAsset?: { readonly bucketName: string; readonly objectKey: string };
  readonly externalIngestionRoleArn?: string;
}

export const READ_ONLY_INGESTION_EC2_ACTIONS = [
  'ec2:DescribeInstances',
  'ec2:DescribeVolumes',
  'ec2:DescribeInstanceAttribute',
  'ec2:DescribeAddresses',
] as const;

export const READ_ONLY_INGESTION_STS_ACTIONS = ['sts:GetCallerIdentity'] as const;

export const EXPLICIT_DENY_MUTATING_ACTIONS = [
  'ec2:StopInstances',
  'ec2:StartInstances',
  'ec2:TerminateInstances',
  'ec2:ModifyInstanceAttribute',
  'lambda:PutFunctionConcurrency',
  'lambda:DeleteFunctionConcurrency',
  'iam:*',
] as const;

export function resolveIngestionHandlerAssetDir(): string {
  const dir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../services/estimator/dist/lambda-ec2-ingestion',
  );
  if (!fs.existsSync(path.join(dir, 'index.js'))) {
    throw new Error(
      `Packaged EC2 ingestion Lambda bundle missing at ${dir}. Run "pnpm build" before synthesizing CDK.`,
    );
  }
  return dir;
}

export class CreditGuardEc2IngestionStack extends Stack {
  public readonly dlq: sqs.Queue;
  public readonly ingestionRole: iam.IRole;
  public readonly ingestionFunction: lambda.Function;
  public readonly eventBridgeRule: events.Rule;

  public constructor(scope: Construct, id: string, props: CreditGuardEc2IngestionStackProps) {
    const validated = validateIngestionStackProps(props);
    const catalog = props.livePriceCatalog ? parseEc2PriceCatalog(props.livePriceCatalog) : undefined;
    if (catalog?.rates.some(rate => rate.region !== validated.region || rate.source !== 'aws-price-list-api')) {
      throw new Error('Scoped deployment requires AWS Price List rates for the configured region');
    }

    if (props.publishedAsset && (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(props.publishedAsset.bucketName) ||
      !props.publishedAsset.objectKey || !props.publishedAsset.objectKey.endsWith('.zip'))) {
      throw new Error('Invalid published Lambda asset reference');
    }
    if (props.externalIngestionRoleArn &&
      (!props.publishedAsset || props.externalIngestionRoleArn !==
        `arn:aws:iam::${validated.expectedAwsAccountId}:role/credit-guard-${validated.accountAlias}-ingestion-role`)) {
      throw new Error('The external ingestion role must match the configured account and pilot scope');
    }

    super(scope, id, {
      ...props,
      ...(props.publishedAsset ? { synthesizer: new BootstraplessSynthesizer() } : {}),
      env: {
        account: validated.expectedAwsAccountId,
        region: validated.region,
      },
    });

    this.dlq = new sqs.Queue(this, 'Ec2IngestionDlq', {
      ...(props.externalIngestionRoleArn ? { queueName: `credit-guard-${validated.accountAlias}-ec2-dlq` } : {}),
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.days(validated.dlqRetentionDays),
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const logGroup = new logs.LogGroup(this, 'Ec2IngestionLogGroup', {
      logGroupName: `/aws/lambda/credit-guard-ec2-ingest-${validated.accountAlias}`,
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    if (props.externalIngestionRoleArn) {
      this.ingestionRole = iam.Role.fromRoleArn(this, 'ExternalReadOnlyIngestionRole',
        props.externalIngestionRoleArn, { mutable: false });
    } else {
    this.ingestionRole = new iam.Role(this, 'Ec2ReadOnlyIngestionRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description:
        'Least-privilege read-only IAM role for Credit Guard EventBridge EC2 lifecycle ingestion.',
    });

    this.ingestionRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: 'Ec2ReadOnlyDescribeScopedToRegionAndAccount',
        effect: iam.Effect.ALLOW,
        actions: [...READ_ONLY_INGESTION_EC2_ACTIONS],
        resources: ['*'],
        conditions: {
          StringEquals: {
            'aws:RequestedRegion': validated.region,
            'aws:PrincipalAccount': validated.expectedAwsAccountId,
          },
        },
      }),
    );

    this.ingestionRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: 'StsCallerIdentityAccountVerification',
        effect: iam.Effect.ALLOW,
        actions: [...READ_ONLY_INGESTION_STS_ACTIONS],
        resources: ['*'],
        conditions: {
          StringEquals: {
            'aws:PrincipalAccount': validated.expectedAwsAccountId,
          },
        },
      }),
    );

    this.ingestionRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: 'ScopedCloudWatchLogsWrite',
        effect: iam.Effect.ALLOW,
        actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
        resources: [logGroup.logGroupArn, `${logGroup.logGroupArn}:*`],
      }),
    );

    this.ingestionRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: 'ScopedDlqSendOnIngestionFailure',
        effect: iam.Effect.ALLOW,
        actions: ['sqs:SendMessage'],
        resources: [this.dlq.queueArn],
      }),
    );

    this.ingestionRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: 'DenyWorkloadAndIamMutations',
        effect: iam.Effect.DENY,
        actions: [...EXPLICIT_DENY_MUTATING_ACTIONS],
        resources: ['*'],
      }),
    );
    }

    this.ingestionFunction = new lambda.Function(this, 'Ec2LifecycleIngestionFunction', {
      ...(props.externalIngestionRoleArn ? { functionName: `credit-guard-ec2-ingest-${validated.accountAlias}` } : {}),
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      handler: 'index.handler',
      role: this.ingestionRole,
      logGroup,
      reservedConcurrentExecutions: validated.reserveConcurrency ? 5 : undefined,
      timeout: Duration.seconds(15),
      deadLetterQueueEnabled: true,
      deadLetterQueue: this.dlq,
      description:
        'Read-only Credit Guard EC2 EventBridge lifecycle ingestion entrypoint (dry-run default).',
      environment: {
        CREDIT_GUARD_ACCOUNT_ALIAS: validated.accountAlias,
        CREDIT_GUARD_EXPECTED_ACCOUNT_ID: validated.expectedAwsAccountId,
        CREDIT_GUARD_REGION: validated.region,
        CREDIT_GUARD_SYNTHETIC_MODE: 'false',
        CREDIT_GUARD_INCLUDE_SEEDED_COMPARISON: validated.instanceIds ? 'false' : 'true',
        ...(catalog ? {
          CREDIT_GUARD_REQUIRE_LIVE_PRICING: 'true',
          CREDIT_GUARD_EC2_PRICE_CATALOG: JSON.stringify(catalog),
        } : {}),
        ...(validated.instanceIds ? { CREDIT_GUARD_ALLOWED_EC2_IDS: validated.instanceIds.join(',') } : {}),
        CREDIT_GUARD_DRY_RUN: 'true',
      },
      code: props.publishedAsset
        ? lambda.Code.fromBucket(s3.Bucket.fromBucketName(this, 'PublishedCodeBucket', props.publishedAsset.bucketName), props.publishedAsset.objectKey)
        : lambda.Code.fromAsset(resolveIngestionHandlerAssetDir()),
    });

    this.eventBridgeRule = new events.Rule(this, 'Ec2InstanceStateChangeRule', {
      ...(props.externalIngestionRoleArn ? { ruleName: `credit-guard-${validated.accountAlias}-ec2-events` } : {}),
      description:
        'Routes authorized aws.ec2 state-change events to the read-only Credit Guard EC2 collector.',
      eventPattern: {
        source: ['aws.ec2'],
        detailType: ['EC2 Instance State-change Notification'],
        account: [validated.expectedAwsAccountId],
        detail: {
          ...(validated.instanceIds ? { 'instance-id': [...validated.instanceIds] } : {}),
          state: ['pending', 'running', 'stopping', 'stopped', 'shutting-down', 'terminated'],
        },
      },
      targets: [
        new targets.LambdaFunction(this.ingestionFunction, {
          deadLetterQueue: this.dlq,
          retryAttempts: validated.maxEventRetries,
          maxEventAge: Duration.hours(1),
        }),
      ],
    });

    new CfnOutput(this, 'IngestionRuleName', {
      value: this.eventBridgeRule.ruleName,
    });
    new CfnOutput(this, 'IngestionFunctionName', {
      value: this.ingestionFunction.functionName,
    });
    new CfnOutput(this, 'IngestionDlqName', {
      value: this.dlq.queueName,
    });
  }
}

export function synthCreditGuardEc2IngestionTemplate(params: {
  readonly accountAlias: string;
  readonly expectedAwsAccountId: string;
  readonly region: string;
  readonly stackName?: string;
  readonly maxEventRetries?: number;
  readonly dlqRetentionDays?: number;
  readonly instanceIds?: readonly string[];
  readonly reserveConcurrency?: boolean;
  readonly livePriceCatalog?: Ec2PriceCatalog;
  readonly publishedAsset?: { readonly bucketName: string; readonly objectKey: string };
  readonly externalIngestionRoleArn?: string;
}): Record<string, unknown> {
  const app = new App({ analyticsReporting: false });
  const stackName = params.stackName ?? 'CreditGuardEc2IngestionStack';
  new CreditGuardEc2IngestionStack(app, stackName, {
    accountAlias: params.accountAlias,
    expectedAwsAccountId: params.expectedAwsAccountId,
    region: params.region,
    maxEventRetries: params.maxEventRetries,
    dlqRetentionDays: params.dlqRetentionDays,
    instanceIds: params.instanceIds,
    reserveConcurrency: params.reserveConcurrency,
    livePriceCatalog: params.livePriceCatalog,
    publishedAsset: params.publishedAsset,
    externalIngestionRoleArn: params.externalIngestionRoleArn,
  });
  const assembly = app.synth();
  const artifact = assembly.getStackByName(stackName);
  return artifact.template as Record<string, unknown>;
}
