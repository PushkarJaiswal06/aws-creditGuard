import {
  DeleteFunctionConcurrencyCommand,
  GetFunctionConcurrencyCommand,
  GetFunctionConfigurationCommand,
  LambdaClient,
  ListTagsCommand,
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
  /** Live resource tags, read just before every write so a tag added after setup is honored. */
  getProtectionTags(input: { readonly functionName: string }): Promise<Readonly<Record<string, string>>>;
}

export const PROTECTED_TAG_KEY = 'credit-guard:protected';
export const OPT_IN_TAG_KEY = 'credit-guard:opt-in';

export type LiveTagProtection =
  | { readonly kind: 'clear' }
  | { readonly kind: 'protected' | 'opted-out' | 'not-opted-in' | 'unreadable'; readonly detail: string };

/**
 * Fresh tag gate (A01). The trusted intent says the target was actionable at setup; live tags can
 * only narrow that. `credit-guard:protected=true` or an explicit `credit-guard:opt-in=false` refuses
 * the write, and a tag read that fails also refuses (fail closed). With `requireOptIn` (every new
 * pause), the live tag `credit-guard:opt-in=true` must still be present: removing it revokes consent.
 * Undo omits it, because undo only restores the value recorded before the Guard's own change.
 */
export async function checkLiveTagProtection(
  client: Pick<LambdaConcurrencyControlClient, 'getProtectionTags'>,
  functionName: string,
  options: { readonly requireOptIn?: boolean } = {},
): Promise<LiveTagProtection> {
  let tags: Readonly<Record<string, string>>;
  try {
    tags = await client.getProtectionTags({ functionName });
  } catch (error) {
    return {
      kind: 'unreadable',
      detail: `live tags could not be read (${error instanceof Error ? error.name : 'error'}); failing closed`,
    };
  }
  if (String(tags[PROTECTED_TAG_KEY] ?? '').trim().toLowerCase() === 'true') {
    return { kind: 'protected', detail: `live tag ${PROTECTED_TAG_KEY}=true` };
  }
  if (String(tags[OPT_IN_TAG_KEY] ?? '').trim().toLowerCase() === 'false') {
    return { kind: 'opted-out', detail: `live tag ${OPT_IN_TAG_KEY}=false` };
  }
  if (options.requireOptIn && String(tags[OPT_IN_TAG_KEY] ?? '').trim().toLowerCase() !== 'true') {
    return { kind: 'not-opted-in', detail: `live tag ${OPT_IN_TAG_KEY}=true is no longer present` };
  }
  return { kind: 'clear' };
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
    async getProtectionTags(input): Promise<Readonly<Record<string, string>>> {
      return executeReadScoped(async () => {
        const validatedName = resolveAwsLambdaFunctionName(input.functionName);
        const resource = `arn:aws:lambda:${region}:${expectedAwsAccountId}:function:${validatedName}`;
        const res = await readSdkClient.send(new ListTagsCommand({ Resource: resource }));
        return { ...(res.Tags ?? {}) };
      });
    },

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
