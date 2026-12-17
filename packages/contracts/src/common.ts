import { z } from 'zod';

export const SUPPORTED_SCHEMA_MAJOR = 1;
export const SCHEMA_VERSION_V1 = '1.0.0' as const;

export const SchemaVersionV1Schema = z
  .string()
  .regex(/^1\.\d+\.\d+$/, 'Unsupported or malformed schemaVersion; major version 1.x.y required');

export const NonEmptyIdSchema = z
  .string()
  .min(1, 'Identifier must not be empty')
  .max(256, 'Identifier exceeds maximum length')
  .refine((value) => value.trim() === value && value.length > 0, {
    message: 'Identifier must not contain leading or trailing whitespace',
  });

export const AccountAliasSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/, {
    message: 'Account alias must be 3-64 lowercase alphanumeric or hyphen characters',
  })
  .refine((value) => !/^\d{12}$/.test(value), {
    message: 'Account alias must be pseudonymous, not a raw 12-digit AWS account ID',
  });

export const AwsRegionSchema = z
  .string()
  .regex(/^[a-z]{2}(-[a-z]+)+-\d+$/, 'Region must match AWS region identifier format');

export const ServiceIdSchema = z.enum([
  'aws-lambda',
  'aws-ec2',
  'aws-bedrock',
  'aws-sqs',
  'aws-nat-gateway',
  'aws-cloudwatch-logs',
]);

export type ServiceId = z.infer<typeof ServiceIdSchema>;

const UTC_ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export function isValidUtcTimestamp(value: string): boolean {
  if (!UTC_ISO_PATTERN.test(value)) {
    return false;
  }
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    return false;
  }
  const canonical = new Date(ms).toISOString();
  return canonical.slice(0, 19) === value.slice(0, 19);
}

export const UtcTimestampSchema = z
  .string()
  .refine(isValidUtcTimestamp, {
    message: 'Timestamp must be a valid ISO-8601 UTC instant ending in Z',
  });

export const UtcIntervalSchema = z
  .object({
    startUtc: UtcTimestampSchema,
    endUtc: UtcTimestampSchema,
  })
  .strict()
  .superRefine((val, ctx) => {
    if (Date.parse(val.startUtc) >= Date.parse(val.endUtc)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['endUtc'],
        message: 'Half-open interval [startUtc, endUtc) requires startUtc < endUtc',
      });
    }
  });

export type UtcInterval = z.infer<typeof UtcIntervalSchema>;

export const DecimalStringSchema = z
  .string()
  .regex(/^\d+(?:\.\d{1,12})?$/, 'Must be a non-negative decimal string with up to 12 decimal places');

export const SignedDecimalStringSchema = z
  .string()
  .regex(/^-?\d+(?:\.\d{1,12})?$/, 'Must be a signed decimal string with up to 12 decimal places');

export const RoundingModeSchema = z.literal('HALF_UP');
export type RoundingMode = z.infer<typeof RoundingModeSchema>;

export const MoneySchema = z
  .object({
    currency: z.literal('USD'),
    exactUsd: SignedDecimalStringSchema,
    displayUsd: z.string().regex(/^-?\d+\.\d{2}$/),
    roundedCents: z.number().int(),
    roundingMode: RoundingModeSchema,
  })
  .strict();

export type Money = z.infer<typeof MoneySchema>;

export const AccountModeSchema = z.enum(['free', 'paid']);
export type AccountMode = z.infer<typeof AccountModeSchema>;

export const CoverageStatusSchema = z.enum(['complete', 'partial', 'unknown']);
export type CoverageStatus = z.infer<typeof CoverageStatusSchema>;

export const FreshnessStatusSchema = z.enum(['fresh', 'stale', 'missing']);
export type FreshnessStatus = z.infer<typeof FreshnessStatusSchema>;

export const FreshnessSchema = z
  .object({
    status: FreshnessStatusSchema,
    observedAtUtc: UtcTimestampSchema.nullable(),
    evaluatedAtUtc: UtcTimestampSchema,
    maxAgeSeconds: z.number().int().positive(),
    ageSeconds: z.number().int().nonnegative().nullable(),
  })
  .strict();

export type Freshness = z.infer<typeof FreshnessSchema>;

/**
 * Evaluate evidence freshness in seconds against an evaluation timestamp.
 * Future observations (observedAtUtc > evaluatedAtUtc) fail closed as 'stale'.
 */
export function evaluateFreshness(
  observedAtUtc: string | null,
  evaluatedAtUtc: string,
  maxAgeSeconds: number,
): Freshness {
  if (!Number.isFinite(maxAgeSeconds) || maxAgeSeconds < 0) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'Freshness',
      'maxAgeSeconds must be a finite non-negative number',
      [{ path: 'maxAgeSeconds', message: 'maxAgeSeconds must be a finite non-negative number' }],
    );
  }
  const evaluatedMs = Date.parse(evaluatedAtUtc);
  if (Number.isNaN(evaluatedMs)) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'Freshness',
      'evaluatedAtUtc must be a valid timestamp',
      [{ path: 'evaluatedAtUtc', message: 'evaluatedAtUtc must be a valid timestamp' }],
    );
  }
  if (observedAtUtc === null) {
    return {
      status: 'missing',
      observedAtUtc: null,
      evaluatedAtUtc,
      maxAgeSeconds,
      ageSeconds: null,
    };
  }
  const observedMs = Date.parse(observedAtUtc);
  if (Number.isNaN(observedMs)) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'Freshness',
      'observedAtUtc must be a valid timestamp',
      [{ path: 'observedAtUtc', message: 'observedAtUtc must be a valid timestamp' }],
    );
  }
  const diffSeconds = Math.floor((evaluatedMs - observedMs) / 1000);
  if (diffSeconds < 0) {
    return {
      status: 'stale',
      observedAtUtc,
      evaluatedAtUtc,
      maxAgeSeconds,
      ageSeconds: 0,
    };
  }
  return {
    status: diffSeconds <= maxAgeSeconds ? 'fresh' : 'stale',
    observedAtUtc,
    evaluatedAtUtc,
    maxAgeSeconds,
    ageSeconds: diffSeconds,
  };
}

export type ContractErrorCode = 'UNSUPPORTED_MAJOR_VERSION' | 'INVALID_CONTRACT';

export interface ContractIssue {
  readonly path: string;
  readonly message: string;
}

export class ContractValidationError extends Error {
  public readonly code: ContractErrorCode;
  public readonly schemaName: string;
  public readonly issues: readonly ContractIssue[];

  public constructor(
    code: ContractErrorCode,
    schemaName: string,
    message: string,
    issues: readonly ContractIssue[],
  ) {
    super(message);
    this.name = 'ContractValidationError';
    this.code = code;
    this.schemaName = schemaName;
    this.issues = issues;
  }
}

export type BoundaryParseResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: ContractValidationError };

function detectUnsupportedMajorVersion(input: unknown): ContractValidationError | null {
  if (typeof input !== 'object' || input === null || !('schemaVersion' in input)) {
    return null;
  }
  const version = (input as { readonly schemaVersion?: unknown }).schemaVersion;
  if (typeof version !== 'string') {
    return null;
  }
  const match = /^(\d+)\.\d+\.\d+$/.exec(version);
  if (!match) {
    return null;
  }
  const major = Number(match[1]);
  if (major !== SUPPORTED_SCHEMA_MAJOR) {
    return new ContractValidationError(
      'UNSUPPORTED_MAJOR_VERSION',
      'ContractBoundary',
      `Unsupported schemaVersion '${version}'; expected major version ${SUPPORTED_SCHEMA_MAJOR}.x.y`,
      [{ path: 'schemaVersion', message: `Major version ${major} is unsupported` }],
    );
  }
  return null;
}

export function safeParseWithBoundary<T>(
  schemaName: string,
  schema: z.ZodType<T>,
  input: unknown,
): BoundaryParseResult<T> {
  const versionError = detectUnsupportedMajorVersion(input);
  if (versionError !== null) {
    return {
      ok: false,
      error: new ContractValidationError(
        versionError.code,
        schemaName,
        versionError.message,
        versionError.issues,
      ),
    };
  }

  const parsed = schema.safeParse(input);
  if (parsed.success) {
    return { ok: true, data: parsed.data };
  }

  const issues: ContractIssue[] = parsed.error.issues.map((issue) => ({
    path: issue.path.length > 0 ? issue.path.join('.') : '(root)',
    message: issue.message,
  }));

  return {
    ok: false,
    error: new ContractValidationError(
      'INVALID_CONTRACT',
      schemaName,
      `${schemaName} validation failed: ${issues.map((i) => `${i.path}: ${i.message}`).join('; ')}`,
      issues,
    ),
  };
}

export function parseWithBoundary<T>(
  schemaName: string,
  schema: z.ZodType<T>,
  input: unknown,
): T {
  const result = safeParseWithBoundary(schemaName, schema, input);
  if (!result.ok) {
    throw result.error;
  }
  return result.data;
}

export function canonicalJson(value: unknown): string {
  if (value === undefined) {
    return 'null';
  }
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const rendered = entries.map(
    ([key, entryValue]) => `${JSON.stringify(key)}:${canonicalJson(entryValue)}`,
  );
  return `{${rendered.join(',')}}`;
}
