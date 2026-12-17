import { createHash } from 'node:crypto';
import {
  CloudWatchClient,
  GetMetricDataCommand,
  type GetMetricDataCommandInput,
} from '@aws-sdk/client-cloudwatch';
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
  parseWithBoundary,
} from '@credit-guard/contracts';
import { z } from 'zod';
import {
  adaptAwsSdkCloudWatchSender,
  type CloudWatchMetricsClient,
  type GetMetricDataInput,
  type GetMetricDataOutput,
} from './cloudwatch-client.js';
import {
  adaptAwsSdkLambdaSenders,
  type GetFunctionConcurrencyOutput,
  type GetFunctionConfigurationOutput,
  type LambdaConfigClient,
} from './lambda-config-client.js';

export {
  CloudWatchClient,
  GetMetricDataCommand,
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

function createSdkScopeExecutor<TSdkClient extends { readonly config: Record<string, unknown> }>(params: {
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

export interface ScopedAwsReadOnlyClients {
  readonly accountAlias: string;
  readonly region: string;
  readonly expectedAwsAccountId: string;
  readonly cloudWatchClient: CloudWatchMetricsClient;
  readonly lambdaConfigClient: LambdaConfigClient;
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
  };
}
