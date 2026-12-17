import { describe, expect, it } from 'vitest';
import { ContractValidationError, SCHEMA_VERSION_V1 } from '@credit-guard/contracts';
import {
  CloudWatchClient,
  GetFunctionConcurrencyCommand,
  GetFunctionConfigurationCommand,
  GetMetricDataCommand,
  LambdaClient,
  WINTER_FEST_REHEARSAL_TARGET,
  buildLambdaConfigFixture,
  buildPaginatedSpikeGetMetricDataPages,
  collectLambdaCloudWatchUsage,
  collectLambdaConfiguration,
  createScopedAwsReadOnlyClients,
  type StsCallerIdentityClientFactory,
} from '@credit-guard/collectors';
import {
  REHEARSAL_LAMBDA_ID,
  buildPaidFundingZeroCredit,
  buildRehearsalWorkloadIntent,
  evaluateReadOnlyLambdaIncident,
} from '@credit-guard/estimator';

function createMockCredentialsProvider(
  accessKeyId = 'AKIAIOSFODNN7EXAMPLE',
  secretAccessKey = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  expiration?: Date,
) {
  return async () => ({
    accessKeyId,
    secretAccessKey,
    ...(expiration ? { expiration } : {}),
  });
}

function createFakeCloudWatchSdkClient(params: {
  readonly region: string;
  readonly credentials?: () => Promise<{
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
    expiration?: Date;
  }>;
  readonly omitRegionProvider?: boolean;
  readonly pages?: ReturnType<typeof buildPaginatedSpikeGetMetricDataPages>;
  readonly onSend?: (seenAccessKeyId: string | undefined) => void;
}): CloudWatchClient {
  const client = {
    config: {
      ...(params.omitRegionProvider ? {} : { region: async () => params.region }),
      credentials: params.credentials ?? createMockCredentialsProvider(),
    },
    async send(command: unknown) {
      if (!(command instanceof GetMetricDataCommand)) {
        throw new Error('Only read-only GetMetricDataCommand is permitted');
      }
      const resolvedCreds =
        typeof client.config.credentials === 'function' ? await client.config.credentials() : undefined;
      params.onSend?.(resolvedCreds?.accessKeyId);
      const token = command.input.NextToken;
      const page = token ? params.pages?.[1] : params.pages?.[0];
      return {
        $metadata: { httpStatusCode: 200, requestId: 'req-cw-mock' },
        MetricDataResults: page?.MetricDataResults ?? [],
        NextToken: page?.NextToken,
        Messages: page?.Messages,
      };
    },
  };
  return client as unknown as CloudWatchClient;
}

function createFakeLambdaSdkClient(params: {
  readonly region: string;
  readonly awsAccountId: string;
  readonly credentials?: () => Promise<{
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
    expiration?: Date;
  }>;
  readonly omitRegionProvider?: boolean;
  readonly reservedConcurrency?: number;
  readonly onSend?: (seenAccessKeyId: string | undefined) => void;
}): LambdaClient {
  const client = {
    config: {
      ...(params.omitRegionProvider ? {} : { region: async () => params.region }),
      credentials: params.credentials ?? createMockCredentialsProvider(),
    },
    async send(command: unknown) {
      const resolvedCreds =
        typeof client.config.credentials === 'function' ? await client.config.credentials() : undefined;
      params.onSend?.(resolvedCreds?.accessKeyId);
      if (command instanceof GetFunctionConfigurationCommand) {
        return {
          $metadata: { httpStatusCode: 200, requestId: 'req-lambda-cfg' },
          FunctionName: WINTER_FEST_REHEARSAL_TARGET.functionName,
          FunctionArn: `arn:aws:lambda:${params.region}:${params.awsAccountId}:function:${WINTER_FEST_REHEARSAL_TARGET.functionName}`,
          MemorySize: 1024,
          Architectures: ['arm64'],
          RevisionId: 'rev-pinned-sdk-42',
          LastModified: '2026-12-18T17:00:00.000+0000',
          // Sensitive fields that MUST NOT escape createAwsSdkLambdaConfigClient
          Environment: { Variables: { SECRET_API_KEY: 'super-secret-value' } },
          Role: `arn:aws:iam::${params.awsAccountId}:role/sensitive-role-name`,
          VpcConfig: { SubnetIds: ['subnet-12345'] },
        };
      }
      if (command instanceof GetFunctionConcurrencyCommand) {
        return {
          $metadata: { httpStatusCode: 200, requestId: 'req-lambda-conc' },
          ReservedConcurrentExecutions: params.reservedConcurrency ?? 120,
        };
      }
      throw new Error('Only read-only Lambda configuration/concurrency commands are permitted');
    },
  };
  return client as unknown as LambdaClient;
}

describe('AWS SDK v3 read-only runtime adapters and STS credential binding (C-01, H-03)', () => {
  const refUtc = '2026-12-18T22:16:00Z';
  const queryWindow = { startUtc: '2026-12-18T22:00:00Z', endUtc: '2026-12-18T22:15:00Z' } as const;
  const collectorTarget = {
    schemaVersion: SCHEMA_VERSION_V1,
    accountAlias: 'winter-fest-demo',
    region: 'us-east-1',
    functionName: WINTER_FEST_REHEARSAL_TARGET.functionName,
    resourceId: REHEARSAL_LAMBDA_ID,
    architecture: 'arm64' as const,
    allocatedMemoryMb: 1024,
    triggerType: 'sqs' as const,
  };
  const pages = buildPaginatedSpikeGetMetricDataPages({
    baseHourUtc: queryWindow.startUtc,
  });

  it('requires expectedAwsAccountId, verifies STS per-client credentials, strips sensitive Lambda fields, and runs S02 read-only incident entry', async () => {
    const stsSeenKeys: string[] = [];
    const stsClientFactory: StsCallerIdentityClientFactory = ({ credentials }) => ({
      async getCallerIdentity() {
        const resolved = await credentials();
        stsSeenKeys.push(resolved.accessKeyId);
        return { Account: '111122223333' };
      },
    });

    const cwSdk = createFakeCloudWatchSdkClient({
      region: 'us-east-1',
      credentials: createMockCredentialsProvider('AKIA_CW_VALID'),
      pages,
    });
    const lambdaSdk = createFakeLambdaSdkClient({
      region: 'us-east-1',
      awsAccountId: '111122223333',
      credentials: createMockCredentialsProvider('AKIA_LAMBDA_VALID'),
    });

    const scoped = createScopedAwsReadOnlyClients({
      accountAlias: 'winter-fest-demo',
      region: 'us-east-1',
      expectedAwsAccountId: '111122223333',
      cloudWatchSdkClient: cwSdk,
      lambdaSdkClient: lambdaSdk,
      stsClientFactory,
    });

    // Direct adapter call confirms sensitive SDK fields never leak across boundary
    const rawConfig = await scoped.lambdaConfigClient.getFunctionConfiguration({
      FunctionName: WINTER_FEST_REHEARSAL_TARGET.functionName,
    });
    const rawConcurrency = await scoped.lambdaConfigClient.getFunctionConcurrency({
      FunctionName: WINTER_FEST_REHEARSAL_TARGET.functionName,
    });
    expect(Object.keys(rawConfig).sort()).toEqual([
      'Architectures',
      'FunctionArn',
      'FunctionName',
      'LastModified',
      'MemorySize',
      'RevisionId',
    ]);
    expect(Object.keys(rawConcurrency)).toEqual(['ReservedConcurrentExecutions']);
    expect(JSON.stringify(rawConfig)).not.toContain('SECRET_API_KEY');
    expect(JSON.stringify(rawConfig)).not.toContain('$metadata');
    expect(JSON.stringify(rawConfig)).not.toContain('sensitive-role-name');

    const intent = buildRehearsalWorkloadIntent({
      referenceUtc: refUtc,
      protectionStatus: 'opted-in',
      resourceId: REHEARSAL_LAMBDA_ID,
    });

    const assessment = await evaluateReadOnlyLambdaIncident({
      cloudWatchClient: scoped.cloudWatchClient,
      lambdaConfigClient: scoped.lambdaConfigClient,
      functionName: WINTER_FEST_REHEARSAL_TARGET.functionName,
      intent,
      funding: buildPaidFundingZeroCredit(),
      queryWindow,
      collectedAtUtc: refUtc,
      forecastHorizon: { startUtc: refUtc, endUtc: '2026-12-21T22:16:00Z' },
      expectedAwsAccountId: scoped.expectedAwsAccountId,
      isSynthetic: true,
    });

    expect(stsSeenKeys).toContain('AKIA_CW_VALID');
    expect(stsSeenKeys).toContain('AKIA_LAMBDA_VALID');
    expect(assessment.incident.status).toBe('awaiting-approval');
    expect(assessment.collection.pagesFetched).toBe(2);
    expect(assessment.proposal?.dryRun).toBe(true);
    expect(assessment.dryRunCheck?.outcome).toBe('dry-run-no-mutation');
    expect(assessment.dryRunCheck?.mutated).toBe(false);
  });

  it('rejects omitted or malformed expectedAwsAccountId on live scoped clients', () => {
    expect(() =>
      createScopedAwsReadOnlyClients({
        accountAlias: 'winter-fest-demo',
        region: 'us-east-1',
        // @ts-expect-error testing fail-closed omission at boundary
        expectedAwsAccountId: undefined,
      }),
    ).toThrow(ContractValidationError);
  });

  it('rejects STS GetCallerIdentity mismatch BEFORE dispatching CloudWatch or Lambda SDK calls and redacts account IDs', async () => {
    let cwCalls = 0;
    let lambdaCalls = 0;

    const scoped = createScopedAwsReadOnlyClients({
      accountAlias: 'winter-fest-demo',
      region: 'us-east-1',
      expectedAwsAccountId: '111122223333',
      cloudWatchSdkClient: createFakeCloudWatchSdkClient({
        region: 'us-east-1',
        pages,
        onSend: () => {
          cwCalls += 1;
        },
      }),
      lambdaSdkClient: createFakeLambdaSdkClient({
        region: 'us-east-1',
        awsAccountId: '999988887777',
        onSend: () => {
          lambdaCalls += 1;
        },
      }),
      stsClientFactory: () => ({
        async getCallerIdentity() {
          return { Account: '999988887777' };
        },
      }),
    });

    let cwErr: unknown;
    try {
      await collectLambdaCloudWatchUsage({
        client: scoped.cloudWatchClient,
        target: collectorTarget,
        queryWindow,
        collectedAtUtc: refUtc,
      });
    } catch (err) {
      cwErr = err;
    }

    expect(cwErr).toBeInstanceOf(ContractValidationError);
    expect((cwErr as Error).message).not.toContain('999988887777');
    expect((cwErr as Error).message).not.toContain('111122223333');
    expect(cwCalls).toBe(0);

    await expect(
      collectLambdaConfiguration({
        client: scoped.lambdaConfigClient,
        accountAlias: 'winter-fest-demo',
        region: 'us-east-1',
        functionName: WINTER_FEST_REHEARSAL_TARGET.functionName,
        resourceId: REHEARSAL_LAMBDA_ID,
        collectedAtUtc: refUtc,
        expectedAwsAccountId: '111122223333',
      }),
    ).rejects.toThrow(ContractValidationError);
    expect(lambdaCalls).toBe(0);
  });

  it('isolates independently injected CloudWatch and Lambda client identities via STS', async () => {
    let lambdaCalls = 0;
    const stsFactory: StsCallerIdentityClientFactory = ({ credentials }) => ({
      async getCallerIdentity() {
        const c = await credentials();
        if (c.accessKeyId === 'AKIA_GOOD_ACCOUNT') {
          return { Account: '111122223333' };
        }
        return { Account: '999988887777' };
      },
    });

    const scoped = createScopedAwsReadOnlyClients({
      accountAlias: 'winter-fest-demo',
      region: 'us-east-1',
      expectedAwsAccountId: '111122223333',
      cloudWatchSdkClient: createFakeCloudWatchSdkClient({
        region: 'us-east-1',
        credentials: createMockCredentialsProvider('AKIA_GOOD_ACCOUNT'),
        pages,
      }),
      lambdaSdkClient: createFakeLambdaSdkClient({
        region: 'us-east-1',
        awsAccountId: '111122223333',
        credentials: createMockCredentialsProvider('AKIA_WRONG_ACCOUNT'),
        onSend: () => {
          lambdaCalls += 1;
        },
      }),
      stsClientFactory: stsFactory,
    });

    const cwResult = await collectLambdaCloudWatchUsage({
      client: scoped.cloudWatchClient,
      target: collectorTarget,
      queryWindow,
      collectedAtUtc: refUtc,
    });
    expect(cwResult.observations.length).toBeGreaterThan(0);

    await expect(
      collectLambdaConfiguration({
        client: scoped.lambdaConfigClient,
        accountAlias: 'winter-fest-demo',
        region: 'us-east-1',
        functionName: WINTER_FEST_REHEARSAL_TARGET.functionName,
        resourceId: REHEARSAL_LAMBDA_ID,
        collectedAtUtc: refUtc,
        expectedAwsAccountId: '111122223333',
      }),
    ).rejects.toThrow(ContractValidationError);
    expect(lambdaCalls).toBe(0);
  });

  it('re-verifies STS when credentials rotate between calls and pins verified credentials during dispatch', async () => {
    let phase = 1;
    let cwSendCount = 0;
    const keysUsedDuringSend: string[] = [];
    const fixedPhase1Expiry = new Date(Date.now() + 60_000);
    const rotatingCreds = async () => {
      if (phase === 1) {
        return {
          accessKeyId: 'AKIA_PHASE1_VALID',
          secretAccessKey: 'sec1',
          expiration: fixedPhase1Expiry,
        };
      }
      // On phase 2, alternate on subsequent calls to test both pinning and re-verification
      phase += 1;
      if (phase === 3) {
        return {
          accessKeyId: 'AKIA_PHASE1_VALID',
          secretAccessKey: 'sec1',
          expiration: fixedPhase1Expiry,
        };
      }
      return {
        accessKeyId: 'AKIA_ROTATED_FOREIGN',
        secretAccessKey: 'sec2',
      };
    };

    const stsChecks: string[] = [];
    const scoped = createScopedAwsReadOnlyClients({
      accountAlias: 'winter-fest-demo',
      region: 'us-east-1',
      expectedAwsAccountId: '111122223333',
      cloudWatchSdkClient: createFakeCloudWatchSdkClient({
        region: 'us-east-1',
        credentials: rotatingCreds,
        pages,
        onSend: (key) => {
          cwSendCount += 1;
          if (key) keysUsedDuringSend.push(key);
        },
      }),
      lambdaSdkClient: createFakeLambdaSdkClient({
        region: 'us-east-1',
        awsAccountId: '111122223333',
      }),
      stsClientFactory: ({ credentials }) => ({
        async getCallerIdentity() {
          const c = await credentials();
          stsChecks.push(c.accessKeyId);
          return { Account: c.accessKeyId === 'AKIA_PHASE1_VALID' ? '111122223333' : '888877776666' };
        },
      }),
    });

    // First paginated sweep (2 pages) with AKIA_PHASE1_VALID -> STS verified once, both pages pinned cleanly
    await collectLambdaCloudWatchUsage({
      client: scoped.cloudWatchClient,
      target: collectorTarget,
      queryWindow,
      collectedAtUtc: refUtc,
    });
    expect(stsChecks).toEqual(['AKIA_PHASE1_VALID']);
    expect(cwSendCount).toBe(2);

    // Trigger rotation mid-call on phase=2 -> STS gets AKIA_PHASE1_VALID while unpinned provider would flip;
    // pinning ensures send() uses AKIA_PHASE1_VALID cleanly
    phase = 2;
    await scoped.cloudWatchClient.getMetricData({
      MetricDataQueries: [],
      StartTime: new Date(queryWindow.startUtc),
      EndTime: new Date(queryWindow.endUtc),
    });
    expect(keysUsedDuringSend.every((k) => k === 'AKIA_PHASE1_VALID')).toBe(true);

    // Next call resolves AKIA_ROTATED_FOREIGN -> re-invokes STS and blocks BEFORE send()
    const sendBeforeReject = cwSendCount;
    await expect(
      scoped.cloudWatchClient.getMetricData({
        MetricDataQueries: [],
        StartTime: new Date(queryWindow.startUtc),
        EndTime: new Date(queryWindow.endUtc),
      }),
    ).rejects.toThrow(ContractValidationError);
    expect(stsChecks).toEqual(['AKIA_PHASE1_VALID', 'AKIA_ROTATED_FOREIGN']);
    expect(cwSendCount).toBe(sendBeforeReject);
  });

  it('fails closed on expired credentials, LambdaClient/CloudWatchClient region mismatch, and missing config.region', async () => {
    const validSts: StsCallerIdentityClientFactory = () => ({
      async getCallerIdentity() {
        return { Account: '111122223333' };
      },
    });

    // 1. Expired credentials
    const expiredClient = createScopedAwsReadOnlyClients({
      accountAlias: 'winter-fest-demo',
      region: 'us-east-1',
      expectedAwsAccountId: '111122223333',
      cloudWatchSdkClient: createFakeCloudWatchSdkClient({
        region: 'us-east-1',
        credentials: createMockCredentialsProvider(
          'AKIA_EXPIRED',
          'sec',
          new Date(Date.now() - 10_000),
        ),
        pages,
      }),
      stsClientFactory: validSts,
    });
    await expect(
      collectLambdaCloudWatchUsage({
        client: expiredClient.cloudWatchClient,
        target: collectorTarget,
        queryWindow,
        collectedAtUtc: refUtc,
      }),
    ).rejects.toThrow(ContractValidationError);

    // 2. CloudWatchClient region mismatch & LambdaClient region mismatch
    const mismatchedRegionClients = createScopedAwsReadOnlyClients({
      accountAlias: 'winter-fest-demo',
      region: 'us-east-1',
      expectedAwsAccountId: '111122223333',
      cloudWatchSdkClient: createFakeCloudWatchSdkClient({ region: 'eu-west-1', pages }),
      lambdaSdkClient: createFakeLambdaSdkClient({ region: 'eu-west-1', awsAccountId: '111122223333' }),
      stsClientFactory: validSts,
    });
    await expect(
      collectLambdaCloudWatchUsage({
        client: mismatchedRegionClients.cloudWatchClient,
        target: collectorTarget,
        queryWindow,
        collectedAtUtc: refUtc,
      }),
    ).rejects.toThrow(ContractValidationError);
    await expect(
      collectLambdaConfiguration({
        client: mismatchedRegionClients.lambdaConfigClient,
        accountAlias: 'winter-fest-demo',
        region: 'us-east-1',
        functionName: WINTER_FEST_REHEARSAL_TARGET.functionName,
        resourceId: REHEARSAL_LAMBDA_ID,
        collectedAtUtc: refUtc,
        expectedAwsAccountId: '111122223333',
      }),
    ).rejects.toThrow(ContractValidationError);

    // 3. Missing config.region fails closed rather than passing through
    const missingRegionClients = createScopedAwsReadOnlyClients({
      accountAlias: 'winter-fest-demo',
      region: 'us-east-1',
      expectedAwsAccountId: '111122223333',
      cloudWatchSdkClient: createFakeCloudWatchSdkClient({
        region: 'us-east-1',
        omitRegionProvider: true,
        pages,
      }),
      lambdaSdkClient: createFakeLambdaSdkClient({
        region: 'us-east-1',
        awsAccountId: '111122223333',
        omitRegionProvider: true,
      }),
      stsClientFactory: validSts,
    });
    await expect(
      collectLambdaCloudWatchUsage({
        client: missingRegionClients.cloudWatchClient,
        target: collectorTarget,
        queryWindow,
        collectedAtUtc: refUtc,
      }),
    ).rejects.toThrow(ContractValidationError);
    await expect(
      collectLambdaConfiguration({
        client: missingRegionClients.lambdaConfigClient,
        accountAlias: 'winter-fest-demo',
        region: 'us-east-1',
        functionName: WINTER_FEST_REHEARSAL_TARGET.functionName,
        resourceId: REHEARSAL_LAMBDA_ID,
        collectedAtUtc: refUtc,
        expectedAwsAccountId: '111122223333',
      }),
    ).rejects.toThrow(ContractValidationError);
  });
});
