import {
  DeleteFunctionConcurrencyCommand,
  GetFunctionConcurrencyCommand,
  GetFunctionConfigurationCommand,
  LambdaClient,
  PutFunctionConcurrencyCommand,
} from '@aws-sdk/client-lambda';
import {
  AwsAccountIdSchema,
  createSdkScopeExecutor,
  type StsCallerIdentityClientFactory,
} from '@credit-guard/collectors';
import {
  AwsRegionSchema,
  ContractValidationError,
  LambdaConcurrencySnapshotSchema,
  NonEmptyIdSchema,
  parseWithBoundary,
  type LambdaConcurrencySnapshot,
} from '@credit-guard/contracts';

export interface LambdaConcurrencyControlClient {
  getConcurrencyState(input: {
    readonly functionName: string;
    readonly observedAtUtc: string;
  }): Promise<LambdaConcurrencySnapshot>;
  putFunctionConcurrency(input: {
    readonly functionName: string;
    readonly reservedConcurrentExecutions: number;
    readonly updatedAtUtc: string;
  }): Promise<LambdaConcurrencySnapshot>;
  deleteFunctionConcurrency(input: {
    readonly functionName: string;
    readonly updatedAtUtc: string;
  }): Promise<LambdaConcurrencySnapshot>;
}

export function resolveAwsLambdaFunctionName(functionNameOrResourceId: string): string {
  const validated = parseWithBoundary('functionName', NonEmptyIdSchema, functionNameOrResourceId);
  return validated.startsWith('lambda:') ? validated.slice('lambda:'.length) : validated;
}

function assertLambdaFunctionArnMatchesScope(
  functionArn: string | undefined,
  expectedAwsAccountId: string,
  expectedRegion: string,
  expectedFunctionName: string,
): void {
  const normalizedExpected = resolveAwsLambdaFunctionName(expectedFunctionName);
  if (!functionArn) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'ScopeMismatch',
      'GetFunctionConfiguration response missing FunctionArn for scope verification',
      [{ path: 'FunctionArn', message: 'FunctionArn is required for executor scope verification' }],
    );
  }
  const match = /^arn:aws(?:-[a-z]+)?:lambda:([a-z0-9-]+):(\d{12}):function:([^:]+)(?::.*)?$/.exec(
    functionArn,
  );
  if (!match) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'ScopeMismatch',
      'Lambda FunctionArn format invalid',
      [{ path: 'FunctionArn', message: 'Invalid Lambda FunctionArn' }],
    );
  }
  const [, arnRegion, arnAccount, arnName] = match;
  if (
    arnAccount !== expectedAwsAccountId ||
    arnRegion !== expectedRegion ||
    arnName !== normalizedExpected
  ) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'ScopeMismatch',
      'Lambda FunctionArn does not match authorized account, region, or function name',
      [{ path: 'FunctionArn', message: 'Scope mismatch against authorized target' }],
    );
  }
}

async function assertWriteClientRetriesDisabled(sdkClient: LambdaClient): Promise<void> {
  const configRecord = sdkClient.config as unknown as {
    readonly maxAttempts?: () => Promise<number>;
  };
  if (typeof configRecord.maxAttempts === 'function') {
    const configured = await configRecord.maxAttempts();
    if (configured !== 1) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'WriteRetriesForbidden',
        `Mutating Lambda write client must set maxAttempts=1 to prevent blind write retries; got ${configured}`,
        [{ path: 'maxAttempts', message: 'Automatic AWS SDK write retries must be disabled (maxAttempts=1)' }],
      );
    }
  }
}

export function createAwsSdkLambdaConcurrencyControlClient(params: {
  readonly region: string;
  readonly expectedAwsAccountId: string;
  readonly maxWriteAttempts?: 1;
  readonly maxReadAttempts?: number;
  readonly sdkClient?: LambdaClient;
  readonly sdkReadClient?: LambdaClient;
  readonly stsClientFactory?: StsCallerIdentityClientFactory;
}): LambdaConcurrencyControlClient {
  const region = parseWithBoundary('region', AwsRegionSchema, params.region);
  const expectedAwsAccountId = parseWithBoundary(
    'expectedAwsAccountId',
    AwsAccountIdSchema,
    params.expectedAwsAccountId,
  );
  if (params.maxWriteAttempts !== undefined && params.maxWriteAttempts !== 1) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'WriteRetriesForbidden',
      'Mutating Lambda write client must disable automatic SDK retries (maxWriteAttempts=1)',
      [{ path: 'maxWriteAttempts', message: 'Expected 1' }],
    );
  }

  const writeSdkClient =
    params.sdkClient ??
    new LambdaClient({
      region,
      maxAttempts: 1,
    });
  const readSdkClient = params.sdkReadClient ?? writeSdkClient;

  const executeWriteScoped = createSdkScopeExecutor({
    sdkClient: writeSdkClient as unknown as { readonly config: Record<string, unknown> },
    clientName: 'LambdaWriteClient',
    expectedRegion: region,
    expectedAwsAccountId,
    maxAttempts: 1,
    stsClientFactory: params.stsClientFactory,
  });

  const executeReadScoped = createSdkScopeExecutor({
    sdkClient: readSdkClient as unknown as { readonly config: Record<string, unknown> },
    clientName: 'LambdaReadBackClient',
    expectedRegion: region,
    expectedAwsAccountId,
    maxAttempts: params.maxReadAttempts ?? 2,
    stsClientFactory: params.stsClientFactory,
  });

  async function readVerifiedState(
    clientToUse: LambdaClient,
    functionName: string,
    observedAtUtc: string,
  ): Promise<LambdaConcurrencySnapshot> {
    const validatedName = resolveAwsLambdaFunctionName(functionName);
    const [configRes, concurrencyRes] = await Promise.all([
      clientToUse.send(new GetFunctionConfigurationCommand({ FunctionName: validatedName })),
      clientToUse.send(new GetFunctionConcurrencyCommand({ FunctionName: validatedName })),
    ]);
    assertLambdaFunctionArnMatchesScope(
      configRes.FunctionArn,
      expectedAwsAccountId,
      region,
      validatedName,
    );
    const configVersion =
      configRes.RevisionId ?? configRes.LastModified ?? `rev-${validatedName}`;
    const reserved =
      concurrencyRes.ReservedConcurrentExecutions === undefined
        ? null
        : concurrencyRes.ReservedConcurrentExecutions;
    return LambdaConcurrencySnapshotSchema.parse({
      reservedConcurrentExecutions: reserved,
      configVersion,
      observedAtUtc,
    });
  }

  return {
    async getConcurrencyState(input): Promise<LambdaConcurrencySnapshot> {
      return executeReadScoped(() =>
        readVerifiedState(readSdkClient, input.functionName, input.observedAtUtc),
      );
    },

    async putFunctionConcurrency(input): Promise<LambdaConcurrencySnapshot> {
      return executeWriteScoped(async () => {
        await assertWriteClientRetriesDisabled(writeSdkClient);
        const validatedName = resolveAwsLambdaFunctionName(input.functionName);
        if (
          !Number.isInteger(input.reservedConcurrentExecutions) ||
          input.reservedConcurrentExecutions < 0
        ) {
          throw new ContractValidationError(
            'INVALID_CONTRACT',
            'PutFunctionConcurrency',
            'reservedConcurrentExecutions must be a non-negative integer',
            [{ path: 'reservedConcurrentExecutions', message: 'Expected non-negative integer' }],
          );
        }
        const configRes = await writeSdkClient.send(
          new GetFunctionConfigurationCommand({ FunctionName: validatedName }),
        );
        assertLambdaFunctionArnMatchesScope(
          configRes.FunctionArn,
          expectedAwsAccountId,
          region,
          validatedName,
        );
        await writeSdkClient.send(
          new PutFunctionConcurrencyCommand({
            FunctionName: validatedName,
            ReservedConcurrentExecutions: input.reservedConcurrentExecutions,
          }),
        );
        return readVerifiedState(writeSdkClient, validatedName, input.updatedAtUtc);
      });
    },

    async deleteFunctionConcurrency(input): Promise<LambdaConcurrencySnapshot> {
      return executeWriteScoped(async () => {
        await assertWriteClientRetriesDisabled(writeSdkClient);
        const validatedName = resolveAwsLambdaFunctionName(input.functionName);
        const configRes = await writeSdkClient.send(
          new GetFunctionConfigurationCommand({ FunctionName: validatedName }),
        );
        assertLambdaFunctionArnMatchesScope(
          configRes.FunctionArn,
          expectedAwsAccountId,
          region,
          validatedName,
        );
        await writeSdkClient.send(
          new DeleteFunctionConcurrencyCommand({
            FunctionName: validatedName,
          }),
        );
        return readVerifiedState(writeSdkClient, validatedName, input.updatedAtUtc);
      });
    },
  };
}
