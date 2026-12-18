import { createHash } from 'node:crypto';
import {
  CloudWatchClient,
  GetMetricDataCommand,
  type GetMetricDataCommandInput,
} from '@aws-sdk/client-cloudwatch';
import {
  DescribeAddressesCommand,
  DescribeInstanceAttributeCommand,
  DescribeInstancesCommand,
  DescribeVolumesCommand,
  EC2Client,
} from '@aws-sdk/client-ec2';
import {
  GetFunctionConcurrencyCommand,
  GetFunctionConfigurationCommand,
  LambdaClient,
} from '@aws-sdk/client-lambda';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import {
  AccountAliasSchema,
  AwsRegionSchema,
  ContractValidationError,
  Ec2InstanceSpecsSchema,
  parseWithBoundary,
  type Ec2InstanceSpecs,
} from '@credit-guard/contracts';
import { z } from 'zod';
import {
  adaptAwsSdkCloudWatchSender,
  type CloudWatchMetricsClient,
  type GetMetricDataInput,
  type GetMetricDataOutput,
} from './cloudwatch-client.js';
import type { Ec2DescribeClient } from './ec2-event-collector.js';
import {
  adaptAwsSdkLambdaSenders,
  type GetFunctionConcurrencyOutput,
  type GetFunctionConfigurationOutput,
  type LambdaConfigClient,
} from './lambda-config-client.js';

export {
  CloudWatchClient,
  GetMetricDataCommand,
  EC2Client,
  DescribeInstancesCommand,
  DescribeVolumesCommand,
  DescribeInstanceAttributeCommand,
  DescribeAddressesCommand,
  LambdaClient,
  GetFunctionConfigurationCommand,
  GetFunctionConcurrencyCommand,
  STSClient,
  GetCallerIdentityCommand,
};

export const AwsAccountIdSchema = z
  .string()
  .regex(/^\d{12}$/, 'expectedAwsAccountId must be a 12-digit AWS account ID');

export interface ResolvedAwsCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
  readonly expiration?: Date;
  readonly accountId?: string;
}

export interface GetCallerIdentityOutput {
  readonly Account?: string;
}

/**
 * Narrow read-only AWS STS client boundary used solely to bind runtime SDK
 * credentials to an expected 12-digit AWS account ID before any read.
 */
export interface StsCallerIdentityClient {
  getCallerIdentity(): Promise<GetCallerIdentityOutput>;
}

export type StsCallerIdentityClientFactory = (params: {
  readonly region: string;
  readonly credentials: () => Promise<ResolvedAwsCredentials>;
  readonly maxAttempts?: number;
}) => StsCallerIdentityClient;

export const ScopedAwsClientOptionsSchema = z
  .object({
    accountAlias: AccountAliasSchema,
    region: AwsRegionSchema,
    expectedAwsAccountId: AwsAccountIdSchema,
    maxAttempts: z.number().int().min(1).max(5).optional(),
  })
  .strict();

export interface ScopedAwsClientOptions {
  readonly accountAlias: string;
  readonly region: string;
  readonly expectedAwsAccountId: string;
  readonly maxAttempts?: number;
  readonly cloudWatchSdkClient?: CloudWatchClient;
  readonly lambdaSdkClient?: LambdaClient;
  readonly ec2SdkClient?: EC2Client;
  readonly stsClientFactory?: StsCallerIdentityClientFactory;
}

async function assertSdkClientRegionMatches(
  client: { readonly config?: { readonly region?: unknown } },
  expectedRegion: string,
  clientName: string,
): Promise<void> {
  if (typeof client.config?.region !== 'function') {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'ScopeMismatch',
      `${clientName} is missing a callable config.region provider; fail-closed requires explicit region verification`,
      [{ path: 'region', message: `${clientName} config.region provider is required` }],
    );
  }
  const resolved = await (client.config.region as () => Promise<string>)();
  if (resolved !== expectedRegion) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'ScopeMismatch',
      `${clientName} configured region '${String(resolved)}' does not match expected scope region '${expectedRegion}'`,
      [{ path: 'region', message: `${clientName} region mismatch` }],
    );
  }
}

function digestResolvedCredentials(creds: ResolvedAwsCredentials): {
  readonly digest: string;
  readonly expirationMs: number | null;
} {
  let expirationMs: number | null = null;
  if (creds.expiration !== undefined) {
    if (!(creds.expiration instanceof Date) || Number.isNaN(creds.expiration.getTime())) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'ScopeMismatch',
        'Resolved AWS credentials contained an invalid expiration timestamp',
        [{ path: 'credentials.expiration', message: 'Credential expiration must be a valid Date' }],
      );
    }
    expirationMs = creds.expiration.getTime();
  }

  const digest = createHash('sha256')
    .update(creds.accessKeyId)
    .update('\0')
    .update(creds.secretAccessKey)
    .update('\0')
    .update(creds.sessionToken ?? '')
    .update('\0')
    .update(expirationMs === null ? '' : String(expirationMs))
    .digest('hex');

  return { digest, expirationMs };
}

async function resolveSdkCredentials(
  client: { readonly config?: { readonly credentials?: unknown } },
  clientName: string,
  expectedAwsAccountId: string,
): Promise<{
  readonly credentials: ResolvedAwsCredentials;
  readonly originalProvider: unknown;
  readonly digest: string;
  readonly expirationMs: number | null;
}> {
  const originalProvider = client.config?.credentials;
  if (typeof originalProvider !== 'function') {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'ScopeMismatch',
      `${clientName} is missing a callable config.credentials provider; fail-closed requires verifiable credentials`,
      [{ path: 'credentials', message: `${clientName} config.credentials provider is required` }],
    );
  }

  const rawCreds = (await (originalProvider as () => Promise<unknown>).call(
    client.config,
  )) as Partial<ResolvedAwsCredentials> | null | undefined;

  if (
    !rawCreds ||
    typeof rawCreds !== 'object' ||
    typeof rawCreds.accessKeyId !== 'string' ||
    rawCreds.accessKeyId.length === 0 ||
    typeof rawCreds.secretAccessKey !== 'string' ||
    rawCreds.secretAccessKey.length === 0
  ) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'ScopeMismatch',
      `${clientName} resolved incomplete AWS credentials`,
      [{ path: 'credentials', message: `${clientName} returned incomplete AWS credentials` }],
    );
  }

  if (rawCreds.sessionToken !== undefined && typeof rawCreds.sessionToken !== 'string') {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'ScopeMismatch',
      `${clientName} resolved invalid sessionToken type`,
      [{ path: 'credentials.sessionToken', message: 'Invalid AWS sessionToken' }],
    );
  }

  if (rawCreds.accountId !== undefined && rawCreds.accountId !== expectedAwsAccountId) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'ScopeMismatch',
      `${clientName} credential accountId hint does not match expected runtime account scope`,
      [{ path: 'credentials.accountId', message: 'Credential accountId mismatch' }],
    );
  }

  const resolved: ResolvedAwsCredentials = {
    accessKeyId: rawCreds.accessKeyId,
    secretAccessKey: rawCreds.secretAccessKey,
    ...(rawCreds.sessionToken !== undefined ? { sessionToken: rawCreds.sessionToken } : {}),
    ...(rawCreds.expiration !== undefined ? { expiration: rawCreds.expiration } : {}),
    ...(rawCreds.accountId !== undefined ? { accountId: rawCreds.accountId } : {}),
  };

  const { digest, expirationMs } = digestResolvedCredentials(resolved);
  if (expirationMs !== null && expirationMs <= Date.now()) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'ScopeMismatch',
      `${clientName} resolved expired AWS credentials`,
      [{ path: 'credentials.expiration', message: 'Resolved AWS credentials are already expired' }],
    );
  }

  return {
    credentials: resolved,
    originalProvider,
    digest,
    expirationMs,
  };
}

function isPropertyAssignable(obj: object, key: string): boolean {
  let curr: object | null = obj;
  while (curr !== null) {
    const desc = Object.getOwnPropertyDescriptor(curr, key);
    if (desc !== undefined) {
      return Boolean(desc.writable || typeof desc.set === 'function');
    }
    curr = Object.getPrototypeOf(curr) as object | null;
  }
  return !Object.isFrozen(obj);
}

const clientSerializationQueue = new WeakMap<object, Promise<void>>();

async function serializeForSdkClient<T>(sdkClient: object, fn: () => Promise<T>): Promise<T> {
  const prev = clientSerializationQueue.get(sdkClient) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => current);
  clientSerializationQueue.set(sdkClient, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (clientSerializationQueue.get(sdkClient) === chained) {
      clientSerializationQueue.delete(sdkClient);
    }
  }
}

export function createAwsSdkStsClient(params: {
  readonly region: string;
  readonly credentials?: () => Promise<ResolvedAwsCredentials>;
  readonly maxAttempts?: number;
  readonly sdkClient?: STSClient;
}): StsCallerIdentityClient {
  const region = parseWithBoundary('region', AwsRegionSchema, params.region);
  const sdkClient =
    params.sdkClient ??
    new STSClient({
      region,
      maxAttempts: params.maxAttempts ?? 2,
      ...(params.credentials ? { credentials: params.credentials } : {}),
    });

  return {
    async getCallerIdentity(): Promise<GetCallerIdentityOutput> {
      await assertSdkClientRegionMatches(sdkClient, region, 'STSClient');
      const res = await sdkClient.send(new GetCallerIdentityCommand({}));
      return {
        Account: res.Account,
      };
    },
  };
}

export function createSdkScopeExecutor<TSdkClient extends { readonly config: Record<string, unknown> }>(params: {
  readonly sdkClient: TSdkClient;
  readonly clientName: string;
  readonly expectedRegion: string;
  readonly expectedAwsAccountId: string;
  readonly maxAttempts?: number;
  readonly stsClientFactory?: StsCallerIdentityClientFactory;
}): <TResult>(operation: () => Promise<TResult>) => Promise<TResult> {
  const verifiedCredentials = new Map<string, number | null>();
  const stsFactory: StsCallerIdentityClientFactory =
    params.stsClientFactory ??
    ((stsParams) =>
      createAwsSdkStsClient({
        region: stsParams.region,
        credentials: stsParams.credentials,
        maxAttempts: stsParams.maxAttempts,
      }));

  return async <TResult>(operation: () => Promise<TResult>): Promise<TResult> => {
    return serializeForSdkClient(params.sdkClient, async () => {
      await assertSdkClientRegionMatches(params.sdkClient, params.expectedRegion, params.clientName);

      const { credentials, originalProvider, digest, expirationMs } = await resolveSdkCredentials(
        params.sdkClient,
        params.clientName,
        params.expectedAwsAccountId,
      );

      const cacheKey = `${params.expectedRegion}:${digest}`;
      const cachedExpiry = verifiedCredentials.get(cacheKey);
      const cacheValid =
        cachedExpiry !== undefined && (cachedExpiry === null || cachedExpiry > Date.now());

      if (!cacheValid) {
        verifiedCredentials.delete(cacheKey);
        const stsClient = stsFactory({
          region: params.expectedRegion,
          credentials: async () => credentials,
          maxAttempts: params.maxAttempts,
        });
        const identity = await stsClient.getCallerIdentity();
        if (
          typeof identity.Account !== 'string' ||
          !/^\d{12}$/.test(identity.Account) ||
          identity.Account !== params.expectedAwsAccountId
        ) {
          throw new ContractValidationError(
            'INVALID_CONTRACT',
            'ScopeMismatch',
            `${params.clientName} STS caller identity does not match expected AWS account scope`,
            [
              {
                path: 'expectedAwsAccountId',
                message: 'STS GetCallerIdentity account mismatch for client credentials',
              },
            ],
          );
        }
        verifiedCredentials.set(cacheKey, expirationMs);
      }

      // Pin the verified credential object during dispatch so a rotating provider
      // cannot silently refresh to unverified credentials between STS and the read call.
      // Fail closed before dispatch if verified credentials cannot be bound.
      const configRecord = params.sdkClient.config;
      if (!isPropertyAssignable(configRecord, 'credentials')) {
        throw new ContractValidationError(
          'INVALID_CONTRACT',
          'ScopeMismatch',
          `${params.clientName} config.credentials is read-only/frozen; verified credentials cannot be bound before dispatch`,
          [
            {
              path: 'credentials',
              message: 'Verified credentials cannot be bound onto non-writable client config',
            },
          ],
        );
      }

      let boundInvoked = false;
      const pinnedProvider = async () => {
        boundInvoked = true;
        return credentials;
      };
      try {
        configRecord.credentials = pinnedProvider;
      } catch {
        throw new ContractValidationError(
          'INVALID_CONTRACT',
          'ScopeMismatch',
          `${params.clientName} config.credentials rejected credential binding before dispatch`,
          [{ path: 'credentials', message: 'Client config rejected credential pinning' }],
        );
      }

      try {
        const boundCheck = await resolveSdkCredentials(
          params.sdkClient,
          params.clientName,
          params.expectedAwsAccountId,
        );
        if (!boundInvoked || boundCheck.digest !== digest) {
          throw new ContractValidationError(
            'INVALID_CONTRACT',
            'ScopeMismatch',
            `${params.clientName} failed to bind verified credentials onto client config`,
            [
              {
                path: 'credentials',
                message: 'Verified credentials did not remain bound after assignment',
              },
            ],
          );
        }
        return await operation();
      } finally {
        configRecord.credentials = originalProvider;
      }
    });
  };
}

export function createAwsSdkCloudWatchClient(params: {
  readonly region: string;
  readonly expectedAwsAccountId: string;
  readonly maxAttempts?: number;
  readonly sdkClient?: CloudWatchClient;
  readonly stsClientFactory?: StsCallerIdentityClientFactory;
}): CloudWatchMetricsClient {
  const region = parseWithBoundary('region', AwsRegionSchema, params.region);
  const expectedAwsAccountId = parseWithBoundary(
    'expectedAwsAccountId',
    AwsAccountIdSchema,
    params.expectedAwsAccountId,
  );
  const sdkClient =
    params.sdkClient ??
    new CloudWatchClient({
      region,
      maxAttempts: params.maxAttempts ?? 2,
    });

  const executeScoped = createSdkScopeExecutor({
    sdkClient: sdkClient as unknown as { readonly config: Record<string, unknown> },
    clientName: 'CloudWatchClient',
    expectedRegion: region,
    expectedAwsAccountId,
    maxAttempts: params.maxAttempts,
    stsClientFactory: params.stsClientFactory,
  });

  const adapted = adaptAwsSdkCloudWatchSender(
    {
      async send(cmd: GetMetricDataCommand): Promise<GetMetricDataOutput> {
        const res = await sdkClient.send(cmd);
        return {
          NextToken: res.NextToken,
          Messages: res.Messages?.map((m) => ({
            Code: m.Code,
            Value: m.Value,
          })),
          MetricDataResults: res.MetricDataResults?.map((r) => ({
            Id: r.Id,
            Label: r.Label,
            Timestamps: r.Timestamps,
            Values: r.Values,
            StatusCode: r.StatusCode,
            Messages: r.Messages?.map((m) => ({
              Code: m.Code,
              Value: m.Value,
            })),
          })),
        };
      },
    },
    (input: GetMetricDataInput) => {
      const cmdInput: GetMetricDataCommandInput = {
        StartTime: input.StartTime,
        EndTime: input.EndTime,
        NextToken: input.NextToken,
        ScanBy: input.ScanBy,
        MaxDatapoints: input.MaxDatapoints,
        MetricDataQueries: input.MetricDataQueries.map((q) => ({
          Id: q.Id,
          ReturnData: q.ReturnData,
          ...(q.MetricStat
            ? {
                MetricStat: {
                  Period: q.MetricStat.Period,
                  Stat: q.MetricStat.Stat,
                  Metric: {
                    Namespace: q.MetricStat.Metric.Namespace,
                    MetricName: q.MetricStat.Metric.MetricName,
                    Dimensions: q.MetricStat.Metric.Dimensions?.map((d) => ({
                      Name: d.Name,
                      Value: d.Value,
                    })),
                  },
                },
              }
            : {}),
        })),
      };
      return new GetMetricDataCommand(cmdInput);
    },
  );

  return {
    async getMetricData(input: GetMetricDataInput): Promise<GetMetricDataOutput> {
      return executeScoped(() => adapted.getMetricData(input));
    },
  };
}

export function createAwsSdkLambdaConfigClient(params: {
  readonly region: string;
  readonly expectedAwsAccountId: string;
  readonly maxAttempts?: number;
  readonly sdkClient?: LambdaClient;
  readonly stsClientFactory?: StsCallerIdentityClientFactory;
}): LambdaConfigClient {
  const region = parseWithBoundary('region', AwsRegionSchema, params.region);
  const expectedAwsAccountId = parseWithBoundary(
    'expectedAwsAccountId',
    AwsAccountIdSchema,
    params.expectedAwsAccountId,
  );
  const sdkClient =
    params.sdkClient ??
    new LambdaClient({
      region,
      maxAttempts: params.maxAttempts ?? 2,
    });

  const executeScoped = createSdkScopeExecutor({
    sdkClient: sdkClient as unknown as { readonly config: Record<string, unknown> },
    clientName: 'LambdaClient',
    expectedRegion: region,
    expectedAwsAccountId,
    maxAttempts: params.maxAttempts,
    stsClientFactory: params.stsClientFactory,
  });

  const adapted = adaptAwsSdkLambdaSenders(
    {
      async send(cmd: GetFunctionConfigurationCommand | GetFunctionConcurrencyCommand): Promise<
        GetFunctionConfigurationOutput & GetFunctionConcurrencyOutput
      > {
        if (cmd instanceof GetFunctionConfigurationCommand) {
          const res = await sdkClient.send(cmd);
          return {
            FunctionName: res.FunctionName,
            FunctionArn: res.FunctionArn,
            MemorySize: res.MemorySize,
            Architectures: res.Architectures,
            RevisionId: res.RevisionId,
            LastModified: res.LastModified,
          };
        }
        const res = await sdkClient.send(cmd);
        return {
          ReservedConcurrentExecutions: res.ReservedConcurrentExecutions,
        };
      },
    },
    {
      createGetFunctionConfigurationCommand: (input) =>
        new GetFunctionConfigurationCommand({ FunctionName: input.FunctionName }),
      createGetFunctionConcurrencyCommand: (input) =>
        new GetFunctionConcurrencyCommand({ FunctionName: input.FunctionName }),
    },
  );

  return {
    async getFunctionConfiguration(input): Promise<GetFunctionConfigurationOutput> {
      return executeScoped(() => adapted.getFunctionConfiguration(input));
    },
    async getFunctionConcurrency(input): Promise<GetFunctionConcurrencyOutput> {
      return executeScoped(() => adapted.getFunctionConcurrency(input));
    },
  };
}

const Ec2InstanceIdInputSchema = z
  .string()
  .regex(/^i-[a-f0-9]{8,17}$/, 'Expected valid EC2 instance ID');

function mapPlatformDetailsToOs(platformDetails: string | undefined): 'Linux' | 'Windows' | 'RHEL' {
  const normalized = (platformDetails ?? '').toLowerCase();
  if (normalized.includes('windows')) {
    return 'Windows';
  }
  if (normalized.includes('red hat') || normalized.includes('rhel')) {
    return 'RHEL';
  }
  return 'Linux';
}

function mapEc2Tenancy(tenancy: string | undefined): 'shared' | 'dedicated' | 'host' {
  if (tenancy === 'dedicated' || tenancy === 'host') {
    return tenancy;
  }
  return 'shared';
}

const MANAGED_GROUP_TAG_KEYS = new Set([
  'aws:autoscaling:groupName',
  'eks:nodegroup-name',
  'aws:ecs:clusterName',
  'aws:ec2spot:fleet-request-id',
  'aws:cloudformation:stack-id',
  'aws:elasticbeanstalk:environment-id',
]);

const KNOWN_EBS_VOLUME_TYPES = new Set([
  'gp3',
  'gp2',
  'io2',
  'io1',
  'st1',
  'sc1',
  'standard',
] as const);

type MappedEbsVolumeType = 'gp3' | 'gp2' | 'io2' | 'io1' | 'st1' | 'sc1' | 'standard' | 'unknown';

function mapEbsVolumeType(volumeType: string | undefined): MappedEbsVolumeType {
  if (volumeType !== undefined && KNOWN_EBS_VOLUME_TYPES.has(volumeType as never)) {
    return volumeType as MappedEbsVolumeType;
  }
  return 'unknown';
}

function hasTruthyTagValue(value: string | undefined): boolean {
  if (value === undefined) {
    return false;
  }
  const norm = value.trim().toLowerCase();
  return norm.length > 0 && norm !== 'false' && norm !== '0' && norm !== 'no';
}

function deriveManagedGroupAndProtectionSignals(
  rawTags: ReadonlyArray<{ readonly Key?: string; readonly Value?: string }> | undefined,
): {
  readonly managedByGroup: boolean;
  readonly protectedTagDetected: boolean;
} {
  let managedByGroup = false;
  let protectedTagDetected = false;
  for (const tag of rawTags ?? []) {
    const key = tag.Key?.trim();
    const val = tag.Value?.trim();
    if (!key) {
      continue;
    }
    if (MANAGED_GROUP_TAG_KEYS.has(key) && (val ?? '').length > 0) {
      managedByGroup = true;
    }
    if (key === 'credit-guard:protected' && hasTruthyTagValue(val)) {
      protectedTagDetected = true;
    } else if (key === 'credit-guard:protection') {
      const norm = (val ?? '').toLowerCase();
      if (
        norm === 'protected' ||
        norm === 'guard-infrastructure' ||
        norm === 'true' ||
        (hasTruthyTagValue(val) &&
          (/(?<!\d)\d{12}(?!\d)|arn:aws[a-z-]*:|\bi-[a-f0-9]{8,17}\b/i.test(val ?? '') ||
            norm.includes('protected')))
      ) {
        protectedTagDetected = true;
      }
    }
  }
  return { managedByGroup, protectedTagDetected };
}

function redactSafeEc2Tags(
  rawTags: ReadonlyArray<{ readonly Key?: string; readonly Value?: string }> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!rawTags) {
    return out;
  }
  const sensitivePattern = /(?<![\d.])\d{12}(?!\d)|arn:aws[a-z-]*:|\bi-[a-f0-9]{8,17}\b/i;
  for (const tag of rawTags) {
    const key = tag.Key?.trim();
    const val = tag.Value?.trim();
    if (!key || val === undefined) {
      continue;
    }
    if (sensitivePattern.test(key)) {
      continue;
    }
    if (sensitivePattern.test(val)) {
      // Preserve presence of safe tag keys with redacted placeholder so downstream
      // tag protection checks remain effective without leaking raw AWS identifiers.
      out[key] = hasTruthyTagValue(val) ? '[REDACTED_PRESENT]' : '[REDACTED]';
      continue;
    }
    out[key] = val;
  }
  return out;
}

function isInvalidInstanceIdNotFoundError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  const record = err as { readonly name?: unknown; readonly Code?: unknown };
  return (
    record.name === 'InvalidInstanceID.NotFound' || record.Code === 'InvalidInstanceID.NotFound'
  );
}

export function createAwsSdkEc2DescribeClient(params: {
  readonly region: string;
  readonly expectedAwsAccountId: string;
  readonly maxAttempts?: number;
  readonly sdkClient?: EC2Client;
  readonly stsClientFactory?: StsCallerIdentityClientFactory;
}): Ec2DescribeClient {
  const region = parseWithBoundary('region', AwsRegionSchema, params.region);
  const expectedAwsAccountId = parseWithBoundary(
    'expectedAwsAccountId',
    AwsAccountIdSchema,
    params.expectedAwsAccountId,
  );
  const sdkClient =
    params.sdkClient ??
    new EC2Client({
      region,
      maxAttempts: params.maxAttempts ?? 2,
    });

  const executeScoped = createSdkScopeExecutor({
    sdkClient: sdkClient as unknown as { readonly config: Record<string, unknown> },
    clientName: 'EC2Client',
    expectedRegion: region,
    expectedAwsAccountId,
    maxAttempts: params.maxAttempts,
    stsClientFactory: params.stsClientFactory,
  });

  return {
    async describeInstance(input: {
      readonly region: string;
      readonly instanceId: string;
    }): Promise<Ec2InstanceSpecs | null> {
      if (input.region !== region) {
        throw new ContractValidationError(
          'INVALID_CONTRACT',
          'ScopeMismatch',
          `EC2 Describe region '${input.region}' does not match configured client region '${region}'`,
          [{ path: 'region', message: 'EC2 Describe region mismatch' }],
        );
      }
      const instanceId = parseWithBoundary('instanceId', Ec2InstanceIdInputSchema, input.instanceId);

      return executeScoped(async () => {
        let instancesRes;
        try {
          instancesRes = await sdkClient.send(
            new DescribeInstancesCommand({ InstanceIds: [instanceId] }),
          );
        } catch (err) {
          if (isInvalidInstanceIdNotFoundError(err)) {
            return null;
          }
          throw err;
        }
        const inst = instancesRes.Reservations?.[0]?.Instances?.[0];
        if (!inst) {
          return null;
        }

        const specsWarnings: string[] = [];

        // Derive safety signals from raw tags BEFORE redacting sensitive values.
        const tagSignals = deriveManagedGroupAndProtectionSignals(inst.Tags);
        const safeTags = redactSafeEc2Tags(inst.Tags);
        const managedByGroup =
          tagSignals.managedByGroup || inst.InstanceLifecycle === 'spot' || Boolean(inst.SpotInstanceRequestId);

        let rootDeviceType: 'ebs' | 'instance-store' | 'unknown';
        let ebsDetailsComplete = true;
        if (inst.RootDeviceType === 'instance-store') {
          rootDeviceType = 'instance-store';
        } else if (inst.RootDeviceType === 'ebs') {
          rootDeviceType = 'ebs';
        } else {
          rootDeviceType = 'unknown';
          ebsDetailsComplete = false;
          specsWarnings.push(
            'DescribeInstances omitted RootDeviceType; EBS vs instance-store behavior cannot be verified.',
          );
        }

        const volumeIds = (inst.BlockDeviceMappings ?? [])
          .map((m) => m.Ebs?.VolumeId)
          .filter((id): id is string => typeof id === 'string' && id.length > 0);

        const attachedEbsVolumes: Array<{
          readonly volumeType: MappedEbsVolumeType;
          readonly sizeGb: number;
        }> = [];
        let attachedEbsGb = 0;

        if (volumeIds.length > 0) {
          const volumesRes = await sdkClient.send(
            new DescribeVolumesCommand({ VolumeIds: volumeIds }),
          );
          const volumes = volumesRes.Volumes ?? [];
          if (volumes.length < volumeIds.length) {
            ebsDetailsComplete = false;
            specsWarnings.push(
              `DescribeVolumes returned ${volumes.length} of ${volumeIds.length} attached EBS volume(s); EBS coverage incomplete.`,
            );
          }
          for (const vol of volumes) {
            const mappedType = mapEbsVolumeType(vol.VolumeType);
            if (mappedType === 'unknown') {
              ebsDetailsComplete = false;
              specsWarnings.push(
                'DescribeVolumes omitted or returned unrecognized EBS VolumeType; storage pricing incomplete.',
              );
            }
            if (typeof vol.Size === 'number' && Number.isFinite(vol.Size) && vol.Size > 0) {
              const sizeGb = Math.round(vol.Size);
              attachedEbsGb += sizeGb;
              attachedEbsVolumes.push({ volumeType: mappedType, sizeGb });
            } else {
              ebsDetailsComplete = false;
              specsWarnings.push('DescribeVolumes omitted or returned non-positive volume Size.');
            }
          }
        } else if (rootDeviceType === 'ebs') {
          ebsDetailsComplete = false;
          specsWarnings.push(
            'DescribeInstances reported no EBS BlockDeviceMappings for EBS root instance; EBS storage estimate incomplete.',
          );
        }

        const primaryEbsType: MappedEbsVolumeType =
          attachedEbsVolumes[0]?.volumeType ?? (rootDeviceType === 'instance-store' ? 'gp3' : 'unknown');

        const stopAttrRes = await sdkClient.send(
          new DescribeInstanceAttributeCommand({
            InstanceId: instanceId,
            Attribute: 'disableApiStop',
          }),
        );
        const rawStopVal = stopAttrRes.DisableApiStop?.Value;
        const stopProtectionKnown = typeof rawStopVal === 'boolean';
        const stopProtectionEnabled = rawStopVal === true;
        if (!stopProtectionKnown) {
          specsWarnings.push(
            'DescribeInstanceAttribute(disableApiStop) omitted Value; stop protection state is unknown.',
          );
        }

        const addressesRes = await sdkClient.send(
          new DescribeAddressesCommand({
            Filters: [{ Name: 'instance-id', Values: [instanceId] }],
          }),
        );
        const eipCountFromAddresses = (addressesRes.Addresses ?? []).length;
        const publicIpInterfacesCount = (inst.NetworkInterfaces ?? []).filter(
          (eni) => typeof eni.Association?.PublicIp === 'string' && eni.Association.PublicIp.length > 0,
        ).length;
        const elasticIpCount = Math.max(eipCountFromAddresses, publicIpInterfacesCount);

        const instanceType = inst.InstanceType?.trim() || 'unknown-instance-type';
        if (instanceType === 'unknown-instance-type') {
          specsWarnings.push('DescribeInstances omitted InstanceType.');
        }

        return parseWithBoundary('Ec2InstanceSpecs', Ec2InstanceSpecsSchema, {
          instanceType,
          operatingSystem: mapPlatformDetailsToOs(inst.PlatformDetails),
          tenancy: mapEc2Tenancy(inst.Placement?.Tenancy),
          rootDeviceType,
          attachedEbsGb,
          ebsVolumeType: primaryEbsType,
          ...(attachedEbsVolumes.length > 0 ? { attachedEbsVolumes } : {}),
          ebsDetailsComplete,
          stopProtectionKnown,
          ...(tagSignals.protectedTagDetected ? { protectedTagDetected: true } : {}),
          ...(specsWarnings.length > 0 ? { specsWarnings } : {}),
          elasticIpCount,
          stopProtectionEnabled,
          managedByGroup,
          ...(Object.keys(safeTags).length > 0 ? { tags: safeTags } : {}),
        });
      });
    },
  };
}

export interface ScopedAwsReadOnlyClients {
  readonly accountAlias: string;
  readonly region: string;
  readonly expectedAwsAccountId: string;
  readonly cloudWatchClient: CloudWatchMetricsClient;
  readonly lambdaConfigClient: LambdaConfigClient;
  readonly ec2DescribeClient: Ec2DescribeClient;
}

export function createScopedAwsReadOnlyClients(
  params: ScopedAwsClientOptions,
): ScopedAwsReadOnlyClients {
  const validated = parseWithBoundary('ScopedAwsClientOptions', ScopedAwsClientOptionsSchema, {
    accountAlias: params.accountAlias,
    region: params.region,
    expectedAwsAccountId: params.expectedAwsAccountId,
    maxAttempts: params.maxAttempts,
  });

  return {
    accountAlias: validated.accountAlias,
    region: validated.region,
    expectedAwsAccountId: validated.expectedAwsAccountId,
    cloudWatchClient: createAwsSdkCloudWatchClient({
      region: validated.region,
      expectedAwsAccountId: validated.expectedAwsAccountId,
      maxAttempts: validated.maxAttempts,
      sdkClient: params.cloudWatchSdkClient,
      stsClientFactory: params.stsClientFactory,
    }),
    lambdaConfigClient: createAwsSdkLambdaConfigClient({
      region: validated.region,
      expectedAwsAccountId: validated.expectedAwsAccountId,
      maxAttempts: validated.maxAttempts,
      sdkClient: params.lambdaSdkClient,
      stsClientFactory: params.stsClientFactory,
    }),
    ec2DescribeClient: createAwsSdkEc2DescribeClient({
      region: validated.region,
      expectedAwsAccountId: validated.expectedAwsAccountId,
      maxAttempts: validated.maxAttempts,
      sdkClient: params.ec2SdkClient,
      stsClientFactory: params.stsClientFactory,
    }),
  };
}
