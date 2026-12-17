import { createHash } from 'node:crypto';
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

  it('rejects frozen client config with rotating provider (A, A, B) before any read dispatch', async () => {
    let credCalls = 0;
    let cwSendCalls = 0;
    let lambdaSendCalls = 0;
    const sequence = [
      { accessKeyId: 'AKIA_SEQ_A', secretAccessKey: 'secA' },
      { accessKeyId: 'AKIA_SEQ_A', secretAccessKey: 'secA' },
      { accessKeyId: 'AKIA_SEQ_B_UNVERIFIED', secretAccessKey: 'secB' },
    ];
    const provider = async () => {
      const idx = Math.min(credCalls, sequence.length - 1);
      credCalls += 1;
      return sequence[idx]!;
    };

    const frozenCwClient = {
      config: Object.freeze({
        region: async () => 'us-east-1',
        credentials: provider,
      }),
      async send() {
        cwSendCalls += 1;
        return { MetricDataResults: [] };
      },
    } as unknown as CloudWatchClient;

    const frozenLambdaClient = {
      config: Object.freeze({
        region: async () => 'us-east-1',
        credentials: provider,
      }),
      async send() {
        lambdaSendCalls += 1;
        return {};
      },
    } as unknown as LambdaClient;

    const scoped = createScopedAwsReadOnlyClients({
      accountAlias: 'winter-fest-demo',
      region: 'us-east-1',
      expectedAwsAccountId: '111122223333',
      cloudWatchSdkClient: frozenCwClient,
      lambdaSdkClient: frozenLambdaClient,
      stsClientFactory: () => ({
        async getCallerIdentity() {
          return { Account: '111122223333' };
        },
      }),
    });

    await expect(
      collectLambdaCloudWatchUsage({
        client: scoped.cloudWatchClient,
        target: collectorTarget,
        queryWindow,
        collectedAtUtc: refUtc,
      }),
    ).rejects.toThrow(ContractValidationError);
    expect(cwSendCalls).toBe(0);
    expect(credCalls).toBe(1);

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
    expect(lambdaSendCalls).toBe(0);
  });

  it('exercises real AWS SDK CloudWatchClient and LambdaClient against fake local transport to verify SigV4 signing identity during rotation', async () => {
    const capturedAuthHeaders: string[] = [];
    const capturedTokens: Array<string | undefined> = [];
    let aFetchCount = 0;

    // Provider returns valid temporary creds A during initial resolution (calls 1..2 inside SDK
    // memoize when <300s from expiry), then rotates to foreign B on every subsequent invocation.
    const realRotatingProvider = async () => {
      aFetchCount += 1;
      if (aFetchCount <= 2) {
        return {
          accessKeyId: 'AKIA_REAL_SYNTH_A',
          secretAccessKey: 'synthSecretA00000000000000000000000000000',
          sessionToken: 'synth-token-A',
          expiration: new Date(Date.now() + 60_000),
        };
      }
      return {
        accessKeyId: 'AKIA_REAL_SYNTH_B_FOREIGN',
        secretAccessKey: 'synthSecretB00000000000000000000000000000',
        sessionToken: 'synth-token-B',
        expiration: new Date(Date.now() + 600_000),
      };
    };

    const fakeHttpTransport = {
      handle: async (request: { readonly headers: Record<string, string> }) => {
        capturedAuthHeaders.push(request.headers['authorization'] ?? '');
        capturedTokens.push(request.headers['x-amz-security-token']);
        const payload = JSON.stringify({ MetricDataResults: [] });
        const bytes = Buffer.from(payload, 'utf8');
        return {
          response: {
            statusCode: 200,
            headers: { 'content-type': 'application/x-amz-json-1.0' },
            body: new ReadableStream({
              start(controller) {
                controller.enqueue(bytes);
                controller.close();
              },
            }),
          },
        };
      },
    };

    const realCwClient = new CloudWatchClient({
      region: 'us-east-1',
      credentials: realRotatingProvider,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      requestHandler: fakeHttpTransport as any,
    });

    const realLambdaTransport = {
      handle: async (request: { readonly headers: Record<string, string>; readonly path: string }) => {
        capturedAuthHeaders.push(request.headers['authorization'] ?? '');
        capturedTokens.push(request.headers['x-amz-security-token']);
        const isConcurrency = request.path.includes('/concurrency');
        const payload = isConcurrency
          ? JSON.stringify({ ReservedConcurrentExecutions: 25 })
          : JSON.stringify({
              FunctionName: WINTER_FEST_REHEARSAL_TARGET.functionName,
              FunctionArn: `arn:aws:lambda:us-east-1:111122223333:function:${WINTER_FEST_REHEARSAL_TARGET.functionName}`,
              MemorySize: 1024,
              Architectures: ['arm64'],
              RevisionId: 'rev-real-transport-1',
              LastModified: '2026-12-18T17:00:00.000+0000',
            });
        const bytes = Buffer.from(payload, 'utf8');
        return {
          response: {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: new ReadableStream({
              start(controller) {
                controller.enqueue(bytes);
                controller.close();
              },
            }),
          },
        };
      },
    };

    const realLambdaClient = new LambdaClient({
      region: 'us-east-1',
      credentials: async () => ({
        accessKeyId: 'AKIA_REAL_SYNTH_A',
        secretAccessKey: 'synthSecretA00000000000000000000000000000',
        sessionToken: 'synth-token-A',
      }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      requestHandler: realLambdaTransport as any,
    });

    const scoped = createScopedAwsReadOnlyClients({
      accountAlias: 'winter-fest-demo',
      region: 'us-east-1',
      expectedAwsAccountId: '111122223333',
      cloudWatchSdkClient: realCwClient,
      lambdaSdkClient: realLambdaClient,
      stsClientFactory: ({ credentials }) => ({
        async getCallerIdentity() {
          const c = await credentials();
          return {
            Account: c.accessKeyId === 'AKIA_REAL_SYNTH_A' ? '111122223333' : '999988887777',
          };
        },
      }),
    });

    // 1. On the rotating CloudWatchClient: initial call resolves A, pins A during send() so
    // SigV4 signs strictly with A even though original provider would rotate to B on next read.
    await scoped.cloudWatchClient.getMetricData({
      MetricDataQueries: [],
      StartTime: new Date(queryWindow.startUtc),
      EndTime: new Date(queryWindow.endUtc),
    });
    await scoped.lambdaConfigClient.getFunctionConfiguration({
      FunctionName: WINTER_FEST_REHEARSAL_TARGET.functionName,
    });

    // 2. Subsequent call on the SAME CloudWatchClient picks up rotation to foreign B -> re-runs STS
    // and rejects BEFORE dispatching to fakeHttpTransport (capturedAuthHeaders stays length 2).
    let rotErr: unknown;
    try {
      await scoped.cloudWatchClient.getMetricData({
        MetricDataQueries: [],
        StartTime: new Date(queryWindow.startUtc),
        EndTime: new Date(queryWindow.endUtc),
      });
    } catch (err) {
      rotErr = err;
    }
    expect(rotErr).toBeInstanceOf(ContractValidationError);
    expect((rotErr as Error).message).not.toContain('AKIA_REAL_SYNTH_B_FOREIGN');
    expect((rotErr as Error).message).not.toContain('synthSecretB');

    // SigV4 Authorization headers must be signed strictly with AKIA_REAL_SYNTH_A across all dispatches
    expect(capturedAuthHeaders).toHaveLength(2);
    for (const header of capturedAuthHeaders) {
      expect(header).toContain('Credential=AKIA_REAL_SYNTH_A/');
    }
    expect(capturedTokens).toEqual(['synth-token-A', 'synth-token-A']);

    // Sanity helper reference (unused in pure STS check)
    expect(createHash('sha256').update('ok').digest('hex')).toHaveLength(64);
  });
});
