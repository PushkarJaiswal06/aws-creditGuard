import {
  AccountAliasSchema,
  AwsRegionSchema,
  ContractValidationError,
  UtcTimestampSchema,
  parseEc2PriceCatalog,
  parseWithBoundary,
  type CommonIncidentBoard,
  type CommonIncidentEntry,
  type Ec2InventoryItem,
  type Evidence,
} from '@credit-guard/contracts';
import {
  createAwsSdkEc2DescribeClient,
  type EC2Client,
  type Ec2DescribeClient,
  type StsCallerIdentityClientFactory,
} from '@credit-guard/collectors';
import {
  ingestEc2EventBridgeToCommonBoard,
  type Ec2IngestionBoardReport,
} from './ec2-ingestion-entry.js';

export interface Ec2IngestionEmittedRecord {
  readonly kind: 'credit-guard.ec2-ingestion.record.v1';
  readonly emittedAtUtc: string;
  readonly accountAlias: string;
  readonly region: string;
  readonly reportOrigin: CommonIncidentBoard['reportOrigin'];
  readonly fundingForecastProvenance: CommonIncidentBoard['fundingForecastProvenance'];
  readonly ingestionMetrics: Ec2IngestionBoardReport['ingestionMetrics'];
  readonly redactionCheck: Ec2IngestionBoardReport['redactionCheck'];
  readonly ec2Inventory: readonly Ec2InventoryItem[];
  readonly incidentEntries: readonly CommonIncidentEntry[];
  readonly boardSummary: CommonIncidentBoard['summary'];
  readonly evidence: readonly Evidence[];
  readonly awsPermissionsDocumented: readonly string[];
}

export interface Ec2IngestionLambdaDeps {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly nowUtc?: () => string;
  readonly ec2SdkClient?: EC2Client;
  readonly stsClientFactory?: StsCallerIdentityClientFactory;
  readonly describeClient?: Ec2DescribeClient;
  readonly emitRecord?: (record: Ec2IngestionEmittedRecord) => void | Promise<void>;
}

export interface Ec2IngestionLambdaResponse {
  readonly statusCode: 200;
  readonly record: Ec2IngestionEmittedRecord;
}

function extractEventBridgePayloads(event: unknown): unknown[] {
  if (Array.isArray(event)) {
    return event;
  }
  if (event !== null && typeof event === 'object') {
    const asObj = event as { readonly Records?: unknown };
    if (Array.isArray(asObj.Records)) {
      return asObj.Records.map((rec) => {
        if (rec !== null && typeof rec === 'object' && 'body' in rec) {
          const body = (rec as { readonly body?: unknown }).body;
          if (typeof body === 'string') {
            return JSON.parse(body) as unknown;
          }
          return body;
        }
        return rec;
      });
    }
    return [event];
  }
  throw new ContractValidationError(
    'INVALID_CONTRACT',
    'Ec2IngestionLambdaEvent',
    'Expected EventBridge event object, array, or SQS Records batch',
    [{ path: 'event', message: 'Malformed Lambda invocation payload' }],
  );
}

/**
 * Creates a packaged AWS Lambda Node.js handler that validates account/region scope,
 * invokes the scoped read-only EC2 Describe adapter + EventBridge ingestion pipeline,
 * verifies redaction, and emits a sanitized inventory and common incident record.
 */
export function createEc2IngestionLambdaHandler(deps: Ec2IngestionLambdaDeps = {}) {
  return async function ec2IngestionHandler(
    rawEvent: unknown,
  ): Promise<Ec2IngestionLambdaResponse> {
    const env = deps.env ?? process.env;
    const getNowUtc = deps.nowUtc ?? (() => new Date().toISOString());
    // 1. Capture arrival timestamp at handler entry before dispatching Describe calls.
    const arrivalAtUtc = parseWithBoundary('arrivalAtUtc', UtcTimestampSchema, getNowUtc());

    const accountAlias = parseWithBoundary(
      'CREDIT_GUARD_ACCOUNT_ALIAS',
      AccountAliasSchema,
      env['CREDIT_GUARD_ACCOUNT_ALIAS'],
    );
    const region = parseWithBoundary(
      'CREDIT_GUARD_REGION',
      AwsRegionSchema,
      env['CREDIT_GUARD_REGION'],
    );
    const expectedAwsAccountId = env['CREDIT_GUARD_EXPECTED_ACCOUNT_ID'];
    if (!expectedAwsAccountId || !/^\d{12}$/.test(expectedAwsAccountId)) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'ScopeMismatch',
        'CREDIT_GUARD_EXPECTED_ACCOUNT_ID must be configured as a 12-digit AWS account ID',
        [
          {
            path: 'CREDIT_GUARD_EXPECTED_ACCOUNT_ID',
            message: 'Required 12-digit AWS account binding missing from Lambda environment',
          },
        ],
      );
    }

    const isSynthetic = env['CREDIT_GUARD_SYNTHETIC_MODE'] === 'true';
    const includeSeededLambdaComparison = env['CREDIT_GUARD_INCLUDE_SEEDED_COMPARISON'] !== 'false';
    const events = extractEventBridgePayloads(rawEvent);
    const configuredIds = env['CREDIT_GUARD_ALLOWED_EC2_IDS'];
    if (configuredIds !== undefined) {
      const ids = configuredIds.split(',');
      if (ids.some(id => !/^i-[a-f0-9]{8,17}$/.test(id))) {
        throw new Error('Invalid EC2 test instance allowlist');
      }
      for (const event of events) {
        const detail = (event as { detail?: Record<string, unknown> } | null)?.detail;
        const id = detail?.['instance-id'];
        if (typeof id !== 'string' || !ids.includes(id)) {
          throw new Error('EC2 event target is outside the configured test scope');
        }
      }
    }

    const configuredCatalog = env['CREDIT_GUARD_EC2_PRICE_CATALOG'];
    const catalog = configuredCatalog ? parseEc2PriceCatalog(JSON.parse(configuredCatalog)) : undefined;
    if (env['CREDIT_GUARD_REQUIRE_LIVE_PRICING'] === 'true') {
      if (isSynthetic || !catalog || catalog.rates.some(rate =>
        rate.region !== region || rate.source !== 'aws-price-list-api')) {
        throw new Error('Live EC2 pricing requires a scoped AWS Price List catalog');
      }
    }

    const describeClient =
      deps.describeClient ??
      createAwsSdkEc2DescribeClient({
        region,
        expectedAwsAccountId,
        sdkClient: deps.ec2SdkClient,
        stsClientFactory: deps.stsClientFactory,
      });

    // 2. Ingestion pipeline samples inventoryRecordedAtUtc after collection/Describe completes.
    const report = await ingestEc2EventBridgeToCommonBoard({
      accountAlias,
      accountMode: env['CREDIT_GUARD_ACCOUNT_MODE'] === 'paid' ? 'paid' : 'free',
      region,
      expectedAwsAccountId,
      isSynthetic,
      catalog,
      events,
      describeClient,
      allowUnmappedWithDescribe: true,
      defaultReceivedAtUtc: arrivalAtUtc,
      nowUtc: getNowUtc,
      includeSeededLambdaComparison,
    });

    // 3. Capture emission timestamp when publishing the redacted record.
    const emittedAtUtc = parseWithBoundary('emittedAtUtc', UtcTimestampSchema, getNowUtc());
    const emittedMs = Date.parse(emittedAtUtc);
    for (const inv of report.board.ec2Inventory) {
      if (emittedMs < Date.parse(inv.inventoryRecordedAtUtc)) {
        throw new ContractValidationError(
          'INVALID_CONTRACT',
          'TemporalInconsistency',
          `emittedAtUtc (${emittedAtUtc}) precedes inventoryRecordedAtUtc (${inv.inventoryRecordedAtUtc})`,
          [{ path: 'emittedAtUtc', message: 'emittedAtUtc must not precede inventoryRecordedAtUtc' }],
        );
      }
    }

    const record: Ec2IngestionEmittedRecord = {
      kind: 'credit-guard.ec2-ingestion.record.v1',
      emittedAtUtc,
      accountAlias: report.board.accountAlias,
      region,
      reportOrigin: report.board.reportOrigin,
      fundingForecastProvenance: report.board.fundingForecastProvenance,
      ingestionMetrics: report.ingestionMetrics,
      redactionCheck: report.redactionCheck,
      ec2Inventory: report.board.ec2Inventory,
      incidentEntries: report.board.items,
      boardSummary: report.board.summary,
      evidence: report.board.evidence,
      awsPermissionsDocumented: report.awsPermissionsDocumented,
    };

    const emitRecord =
      deps.emitRecord ??
      ((outRecord: Ec2IngestionEmittedRecord) => {
        process.stdout.write(`${JSON.stringify(outRecord)}\n`);
      });
    await emitRecord(record);

    return {
      statusCode: 200,
      record,
    };
  };
}

export const handler = createEc2IngestionLambdaHandler();
