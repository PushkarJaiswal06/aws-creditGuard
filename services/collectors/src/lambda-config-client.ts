import { z } from 'zod';
import {
  AccountAliasSchema,
  AwsRegionSchema,
  ContractValidationError,
  NonEmptyIdSchema,
  SCHEMA_VERSION_V1,
  UtcTimestampSchema,
  parseLambdaRuntimeConfig,
  parseWithBoundary,
  type LambdaArchitecture,
  type LambdaRuntimeConfig,
} from '@credit-guard/contracts';

export interface GetFunctionConfigurationInput {
  readonly FunctionName: string;
}

export interface GetFunctionConfigurationOutput {
  readonly FunctionName?: string;
  readonly FunctionArn?: string;
  readonly MemorySize?: number;
  readonly Architectures?: readonly string[];
  readonly RevisionId?: string;
  readonly LastModified?: string;
}

export interface GetFunctionConcurrencyInput {
  readonly FunctionName: string;
}

export interface GetFunctionConcurrencyOutput {
  readonly ReservedConcurrentExecutions?: number;
}

/**
 * Narrow read-only AWS Lambda client boundary aligned with AWS SDK v3
 * GetFunctionConfiguration and GetFunctionConcurrency. Write/mutation methods are omitted.
 */
export interface LambdaConfigClient {
  getFunctionConfiguration(
    input: GetFunctionConfigurationInput,
  ): Promise<GetFunctionConfigurationOutput>;
  getFunctionConcurrency(
    input: GetFunctionConcurrencyInput,
  ): Promise<GetFunctionConcurrencyOutput>;
}

export const GetFunctionConfigurationOutputSchema = z.object({
  FunctionName: z.string().min(1).optional(),
  FunctionArn: z.string().min(1).optional(),
  MemorySize: z.number().int().min(128).max(10240).optional(),
  Architectures: z.array(z.string().min(1)).optional(),
  RevisionId: z.string().min(1).optional(),
  LastModified: z.string().min(1).optional(),
});

export const GetFunctionConcurrencyOutputSchema = z.object({
  ReservedConcurrentExecutions: z.number().int().nonnegative().optional(),
});

export const CollectLambdaConfigParamsSchema = z
  .object({
    accountAlias: AccountAliasSchema,
    region: AwsRegionSchema,
    functionName: NonEmptyIdSchema,
    resourceId: NonEmptyIdSchema,
    collectedAtUtc: UtcTimestampSchema,
    expectedAwsAccountId: z
      .string()
      .regex(/^\d{12}$/, 'expectedAwsAccountId must be a 12-digit AWS account ID')
      .optional(),
    isSynthetic: z.boolean().optional(),
  })
  .strict();

export interface CollectLambdaConfigParams {
  readonly client: LambdaConfigClient;
  readonly accountAlias: string;
  readonly region: string;
  readonly functionName: string;
  readonly resourceId: string;
  readonly collectedAtUtc: string;
  readonly expectedAwsAccountId?: string;
  readonly isSynthetic?: boolean;
}

/**
 * Normalizes AWS ISO-8601 timestamps (including Lambda's `+0000` suffix) to canonical UTC ISO strings.
 */
export function normalizeAwsTimestampToUtcIso(raw: string): string | null {
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|([+-])(\d{2}):?(\d{2}))$/.exec(
      raw,
    );
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fracRaw = (match[7] ?? '').slice(0, 3).padEnd(3, '0');
  const msPart = Number(fracRaw);
  const tz = match[8];

  let offsetMinutes = 0;
  if (tz !== 'Z') {
    const sign = match[9] === '-' ? -1 : 1;
    const offH = Number(match[10]);
    const offM = Number(match[11]);
    if (offH > 23 || offM > 59) {
      return null;
    }
    offsetMinutes = sign * (offH * 60 + offM);
  }

  const localEpochMs = Date.UTC(year, month - 1, day, hour, minute, second, msPart);
  const checkLocal = new Date(localEpochMs);
  if (
    checkLocal.getUTCFullYear() !== year ||
    checkLocal.getUTCMonth() !== month - 1 ||
    checkLocal.getUTCDate() !== day ||
    checkLocal.getUTCHours() !== hour ||
    checkLocal.getUTCMinutes() !== minute ||
    checkLocal.getUTCSeconds() !== second
  ) {
    return null;
  }

  const utcMs = localEpochMs - offsetMinutes * 60_000;
  return new Date(utcMs).toISOString();
}

export function extractExpectedLambdaFunctionName(
  resourceId: string,
  expectedRegion?: string,
): string {
  if (resourceId.startsWith('lambda:')) {
    return resourceId.slice('lambda:'.length);
  }
  const arnMatch =
    /^arn:aws[a-z-]*:lambda:([a-z0-9-]+):(\d{12}):function:([^:]+)(?::[^:]+)?$/.exec(resourceId);
  if (arnMatch) {
    const arnRegion = arnMatch[1];
    const arnFn = arnMatch[3];
    if (expectedRegion !== undefined && arnRegion !== expectedRegion) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'ScopeMismatch',
        `Resource ARN region '${String(arnRegion)}' does not match workload region '${expectedRegion}'`,
        [{ path: 'resourceId', message: 'Resource ARN region mismatch' }],
      );
    }
    return arnFn ?? resourceId;
  }
  return resourceId;
}

export function assertLambdaResourceBinding(params: {
  readonly resourceId: string;
  readonly functionName: string;
  readonly region?: string;
}): void {
  const expectedFn = extractExpectedLambdaFunctionName(params.resourceId, params.region);
  if (expectedFn !== params.functionName) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'ScopeMismatch',
      `Requested functionName '${params.functionName}' does not match workload resourceId '${params.resourceId}' (expected '${expectedFn}')`,
      [
        {
          path: 'functionName',
          message: 'Requested functionName must match the trusted workload resourceId',
        },
      ],
    );
  }
}

function parseLambdaArchitecture(architectures: readonly string[] | undefined): LambdaArchitecture {
  if (!architectures || architectures.length === 0) {
    return 'x86_64';
  }
  const primary = architectures[0];
  if (primary === 'x86_64' || primary === 'arm64') {
    return primary;
  }
  throw new ContractValidationError(
    'INVALID_CONTRACT',
    'GetFunctionConfigurationOutput',
    `Unsupported Lambda architecture '${String(primary)}'`,
    [{ path: 'Architectures', message: 'Expected x86_64 or arm64' }],
  );
}

function assertLambdaArnScopeMatches(params: {
  readonly arn: string;
  readonly expectedRegion: string;
  readonly expectedFunctionName: string;
  readonly expectedAwsAccountId?: string;
}): void {
  const match = /^arn:aws[a-z-]*:lambda:([a-z0-9-]+):(\d{12}):function:([^:]+)(?::[^:]+)?$/.exec(
    params.arn,
  );
  if (!match) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'GetFunctionConfigurationOutput',
      'Malformed Lambda FunctionArn returned by AWS configuration reader',
      [{ path: 'FunctionArn', message: 'Invalid Lambda function ARN format' }],
    );
  }
  const arnRegion = match[1];
  const arnAccountId = match[2];
  const arnFunctionName = match[3];
  if (arnRegion !== params.expectedRegion || arnFunctionName !== params.expectedFunctionName) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'ScopeMismatch',
      `Lambda FunctionArn region/function (${String(arnRegion)}/${String(arnFunctionName)}) does not match requested scope (${params.expectedRegion}/${params.expectedFunctionName})`,
      [{ path: 'FunctionArn', message: 'FunctionArn scope mismatch' }],
    );
  }
  if (
    params.expectedAwsAccountId !== undefined &&
    arnAccountId !== params.expectedAwsAccountId
  ) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'ScopeMismatch',
      'Lambda FunctionArn AWS account ID does not match expected runtime account scope',
      [{ path: 'FunctionArn', message: 'FunctionArn account mismatch' }],
    );
  }
}

export async function collectLambdaConfiguration(
  params: CollectLambdaConfigParams,
): Promise<LambdaRuntimeConfig> {
  const validated = parseWithBoundary('CollectLambdaConfigParams', CollectLambdaConfigParamsSchema, {
    accountAlias: params.accountAlias,
    region: params.region,
    functionName: params.functionName,
    resourceId: params.resourceId,
    collectedAtUtc: params.collectedAtUtc,
    expectedAwsAccountId: params.expectedAwsAccountId,
    isSynthetic: params.isSynthetic,
  });

  assertLambdaResourceBinding({
    resourceId: validated.resourceId,
    functionName: validated.functionName,
    region: validated.region,
  });

  const [rawConfig, rawConcurrency] = await Promise.all([
    params.client.getFunctionConfiguration({ FunctionName: validated.functionName }),
    params.client.getFunctionConcurrency({ FunctionName: validated.functionName }),
  ]);

  const config = parseWithBoundary(
    'GetFunctionConfigurationOutput',
    GetFunctionConfigurationOutputSchema,
    rawConfig,
  );
  const concurrency = parseWithBoundary(
    'GetFunctionConcurrencyOutput',
    GetFunctionConcurrencyOutputSchema,
    rawConcurrency,
  );

  if (config.FunctionName !== undefined && config.FunctionName !== validated.functionName) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'ScopeMismatch',
      `Returned FunctionName '${config.FunctionName}' does not match requested '${validated.functionName}'`,
      [{ path: 'FunctionName', message: 'FunctionName mismatch' }],
    );
  }
  if (config.FunctionArn !== undefined) {
    assertLambdaArnScopeMatches({
      arn: config.FunctionArn,
      expectedRegion: validated.region,
      expectedFunctionName: validated.functionName,
      expectedAwsAccountId: validated.expectedAwsAccountId,
    });
  } else if (validated.expectedAwsAccountId !== undefined) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'ScopeMismatch',
      'Expected FunctionArn to verify AWS runtime account ID boundary',
      [{ path: 'FunctionArn', message: 'FunctionArn required when expectedAwsAccountId is set' }],
    );
  }
  if (config.MemorySize === undefined) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'GetFunctionConfigurationOutput',
      `Missing MemorySize in GetFunctionConfiguration response for '${validated.functionName}'`,
      [{ path: 'MemorySize', message: 'Allocated memory is required for duration pricing' }],
    );
  }

  let lastModifiedUtc: string | null = null;
  if (config.LastModified !== undefined) {
    const normalized = normalizeAwsTimestampToUtcIso(config.LastModified);
    if (normalized === null) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'GetFunctionConfigurationOutput',
        `Malformed LastModified timestamp '${config.LastModified}'`,
        [{ path: 'LastModified', message: 'Expected valid ISO-8601 timestamp with timezone' }],
      );
    }
    lastModifiedUtc = normalized;
  }

  return parseLambdaRuntimeConfig({
    schemaVersion: SCHEMA_VERSION_V1,
    accountAlias: validated.accountAlias,
    region: validated.region,
    functionName: validated.functionName,
    resourceId: validated.resourceId,
    architecture: parseLambdaArchitecture(config.Architectures),
    allocatedMemoryMb: config.MemorySize,
    reservedConcurrentExecutions:
      concurrency.ReservedConcurrentExecutions !== undefined
        ? concurrency.ReservedConcurrentExecutions
        : null,
    configVersion: config.RevisionId ?? 'unversioned',
    observedAtUtc: validated.collectedAtUtc,
    lastModifiedUtc,
    isSynthetic: validated.isSynthetic ?? false,
  });
}

export function createFixtureLambdaConfigClient(fixture: {
  readonly configuration: GetFunctionConfigurationOutput;
  readonly concurrency?: GetFunctionConcurrencyOutput;
}): LambdaConfigClient {
  return {
    async getFunctionConfiguration(): Promise<GetFunctionConfigurationOutput> {
      return fixture.configuration;
    },
    async getFunctionConcurrency(): Promise<GetFunctionConcurrencyOutput> {
      return fixture.concurrency ?? {};
    },
  };
}

/**
 * Adapts an AWS SDK v3 LambdaClient (or compatible sender) without coupling this package
 * directly to @aws-sdk/client-lambda until concrete runtime wiring is approved.
 */
export function adaptAwsSdkLambdaSenders<TConfigCmd, TConcurrencyCmd>(
  sender: {
    send(command: TConfigCmd): Promise<GetFunctionConfigurationOutput>;
    send(command: TConcurrencyCmd): Promise<GetFunctionConcurrencyOutput>;
  },
  factories: {
    readonly createGetFunctionConfigurationCommand: (
      input: GetFunctionConfigurationInput,
    ) => TConfigCmd;
    readonly createGetFunctionConcurrencyCommand: (
      input: GetFunctionConcurrencyInput,
    ) => TConcurrencyCmd;
  },
): LambdaConfigClient {
  return {
    async getFunctionConfiguration(
      input: GetFunctionConfigurationInput,
    ): Promise<GetFunctionConfigurationOutput> {
      return sender.send(factories.createGetFunctionConfigurationCommand(input));
    },
    async getFunctionConcurrency(
      input: GetFunctionConcurrencyInput,
    ): Promise<GetFunctionConcurrencyOutput> {
      return sender.send(factories.createGetFunctionConcurrencyCommand(input));
    },
  };
}
