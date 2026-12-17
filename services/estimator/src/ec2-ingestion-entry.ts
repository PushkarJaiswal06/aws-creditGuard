import {
  AccountAliasSchema,
  AccountModeSchema,
  AwsRegionSchema,
  ContractValidationError,
  SCHEMA_VERSION_V1,
  UtcTimestampSchema,
  parseCommonIncidentEntry,
  parseEvidence,
  parseWithBoundary,
  type AccountMode,
  type CommonIncidentBoard,
  type CommonIncidentEntry,
  type CreatorAttribution,
  type Ec2IncidentAssessment,
  type Ec2WorkloadIntent,
  type Evidence,
  type Forecast,
} from '@credit-guard/contracts';
import {
  LIVESTREAM_EC2_RESOURCE_ID,
  REHEARSAL_EC2_RESOURCE_ID,
  buildWinterFestEc2FixtureMappings,
  buildWinterFestEc2StateEvents,
  collectEc2CreationEvents,
  type Ec2DescribeClient,
  type Ec2InstanceRegistryEntry,
} from '@credit-guard/collectors';
import {
  buildCommonIncidentBoard,
  formatCommonIncidentBoardMarkdown,
  toCommonIncidentFromSeededReplay,
} from './common-view.js';
import { evaluateEc2CreationIncident } from './ec2-detector.js';
import { WINTER_FEST_ACCOUNT, WINTER_FEST_REGION } from './fixtures.js';
import { runLocalReplay } from './replay.js';

export const EC2_INGESTION_READ_ONLY_ACTIONS = [
  'ec2:DescribeInstances',
  'ec2:DescribeVolumes',
  'ec2:DescribeInstanceAttribute',
  'ec2:DescribeAddresses',
  'sts:GetCallerIdentity',
] as const;

export interface IngestEc2EventBridgeParams {
  readonly accountAlias: string;
  readonly accountMode: AccountMode;
  readonly region: string;
  readonly expectedAwsAccountId?: string;
  readonly isSynthetic?: boolean;
  readonly events: readonly unknown[];
  readonly instanceMappings?: readonly Ec2InstanceRegistryEntry[];
  readonly describeClient?: Ec2DescribeClient;
  readonly allowUnmappedWithDescribe?: boolean;
  readonly receivedAtByEventId?: Readonly<Record<string, string>>;
  readonly defaultReceivedAtUtc: string;
  readonly inventoryRecordedAtUtc?: string;
  readonly referenceUtc?: string;
  readonly nowUtc?: () => string;
  readonly maxObservationAgeSeconds?: number;
  readonly maxActivityAgeSeconds?: number;
  readonly intentsByResourceId?: Readonly<Record<string, Ec2WorkloadIntent>>;
  readonly activityByResourceId?: Readonly<Record<string, unknown>>;
  readonly creatorAttributionByEventId?: Readonly<Record<string, CreatorAttribution>>;
  readonly catalog?: unknown;
  readonly horizonHours?: number;
  readonly fundingForecast?: Forecast | null;
  readonly includeSeededLambdaComparison?: boolean;
}

export interface Ec2IngestionResourceTiming {
  readonly resourceId: string;
  readonly firstEventAtUtc: string;
  readonly firstReceivedAtUtc: string;
  readonly inventoryRecordedAtUtc: string;
  readonly eventToArrivalSeconds: number;
  readonly arrivalToInventorySeconds: number;
  readonly totalProcessingSeconds: number;
  readonly creatorAttributionStatus: string;
}

export interface Ec2IngestionBoardReport {
  readonly board: CommonIncidentBoard;
  readonly markdown: string;
  readonly ec2Assessments: readonly Ec2IncidentAssessment[];
  readonly ingestionMetrics: {
    readonly accountAlias: string;
    readonly region: string;
    readonly isSynthetic: boolean;
    readonly eventsReceived: number;
    readonly observationsAccepted: number;
    readonly duplicateEventsCollapsed: number;
    readonly ec2ResourcesTracked: number;
    readonly seededLambdaComparisonIncluded: boolean;
    readonly timingByResource: readonly Ec2IngestionResourceTiming[];
  };
  readonly redactionCheck: {
    readonly passed: true;
    readonly rawIdentifiersFound: 0;
  };
  readonly awsPermissionsDocumented: readonly string[];
}

function buildDefaultReadOnlyEc2Intent(params: {
  readonly accountAlias: string;
  readonly region: string;
  readonly resourceId: string;
  readonly updatedAtUtc: string;
}): Ec2WorkloadIntent {
  return {
    schemaVersion: SCHEMA_VERSION_V1,
    intentRevision: 1,
    accountAlias: params.accountAlias,
    region: params.region,
    resourceId: params.resourceId,
    service: 'aws-ec2',
    protectionStatus: 'opted-in',
    protectedWindows: [],
    plannedWorkWindows: [],
    optedInActions: [],
    expectedState: 'running',
    updatedBy: 'credit-guard-readonly-ingestion',
    updatedAtUtc: params.updatedAtUtc,
  };
}

function buildScopedSeededLambdaComparison(
  targetAccountAlias: string,
  referenceUtc: string,
): { readonly entry: CommonIncidentEntry; readonly evidence: readonly Evidence[] } {
  const replayReport = runLocalReplay();
  const baseEntry = toCommonIncidentFromSeededReplay(replayReport, referenceUtc);
  const entry =
    baseEntry.accountAlias === targetAccountAlias
      ? baseEntry
      : parseCommonIncidentEntry({
          ...baseEntry,
          accountAlias: targetAccountAlias,
          pendingDecision: {
            ...baseEntry.pendingDecision,
            decisionReason: `[SYNTHETIC BASELINE COMPARISON (${replayReport.seed})] ${baseEntry.pendingDecision.decisionReason}`,
          },
        });
  const evidence = replayReport.run2PostRehearsal.evidence.map((ev) =>
    ev.accountAlias === targetAccountAlias
      ? ev
      : parseEvidence({
          ...ev,
          accountAlias: targetAccountAlias,
        }),
  );
  return { entry, evidence };
}

function assertRedactedOutput(
  payload: unknown,
  expectedAwsAccountId: string | undefined,
): void {
  const serialized = JSON.stringify(payload);
  // Ignore 12+ fractional digits after a decimal point (e.g. exactUsd: "0.052079452055")
  const rawAccountPattern = /(?<![\d.])\d{12}(?!\d)/g;
  const rawArnPattern = /arn:aws[a-z-]*:/i;
  const rawEc2IdPattern = /\bi-[a-f0-9]{8,17}\b/i;

  const accountMatches = serialized.match(rawAccountPattern) ?? [];
  const exactExpectedMatch =
    expectedAwsAccountId !== undefined &&
    new RegExp(`(?<![\\d.])${expectedAwsAccountId}(?!\\d)`).test(serialized);
  if (accountMatches.length > 0 || exactExpectedMatch) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'RedactionViolation',
      'Ingested output contains an unredacted 12-digit AWS account identifier',
      [{ path: 'board', message: 'Raw AWS account ID escaped redaction' }],
    );
  }
  if (rawArnPattern.test(serialized)) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'RedactionViolation',
      'Ingested output contains an unredacted AWS ARN',
      [{ path: 'board', message: 'Raw AWS ARN escaped redaction' }],
    );
  }
  if (rawEc2IdPattern.test(serialized)) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'RedactionViolation',
      'Ingested output contains an unredacted EC2 instance identifier',
      [{ path: 'board', message: 'Raw EC2 instance ID escaped redaction' }],
    );
  }
}

/**
 * Entry point for the read-only EventBridge -> scoped EC2 inventory -> Common Incident Board
 * pipeline (Dec 17 carryover). Fails closed on missing/mismatched AWS account or region scope,
 * collapses duplicate deliveries before optional read-only EC2 Describe calls, records arrival and
 * processing timings, redacts raw AWS identifiers, and attaches the explicitly labeled synthetic S02
 * Lambda replay comparison without contaminating real board totals.
 */
export async function ingestEc2EventBridgeToCommonBoard(
  params: IngestEc2EventBridgeParams,
): Promise<Ec2IngestionBoardReport> {
  const accountAlias = parseWithBoundary('accountAlias', AccountAliasSchema, params.accountAlias);
  const accountMode = parseWithBoundary('accountMode', AccountModeSchema, params.accountMode);
  const region = parseWithBoundary('region', AwsRegionSchema, params.region);
  const isSynthetic = params.isSynthetic ?? false;
  const includeSeededLambdaComparison = params.includeSeededLambdaComparison ?? true;

  if (params.events.length === 0) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'IngestEc2EventBridgeParams',
      'At least one EventBridge EC2 notification is required',
      [{ path: 'events', message: 'Expected non-empty EventBridge event batch' }],
    );
  }

  const collected = await collectEc2CreationEvents({
    events: params.events,
    accountAlias,
    region,
    expectedAwsAccountId: params.expectedAwsAccountId,
    instanceMappings: params.instanceMappings ?? [],
    describeClient: params.describeClient,
    allowUnmappedWithDescribe: params.allowUnmappedWithDescribe,
    receivedAtByEventId: params.receivedAtByEventId,
    defaultReceivedAtUtc: params.defaultReceivedAtUtc,
    maxObservationAgeSeconds: params.maxObservationAgeSeconds ?? 86_400,
    creatorAttributionByEventId: params.creatorAttributionByEventId,
    isSynthetic,
  });

  // Capture inventory completion time AFTER awaited collection/Describe calls finish when no explicit
  // deterministic inventoryRecordedAtUtc was supplied by an offline caller.
  const nowFn = params.nowUtc ?? (() => new Date().toISOString());
  const inventoryRecordedAtUtc = parseWithBoundary(
    'inventoryRecordedAtUtc',
    UtcTimestampSchema,
    params.inventoryRecordedAtUtc ?? nowFn(),
  );
  const referenceUtc = parseWithBoundary(
    'referenceUtc',
    UtcTimestampSchema,
    params.referenceUtc ?? inventoryRecordedAtUtc,
  );

  const observationsByResource = new Map<string, typeof collected.observations[number][]>();
  for (const obs of collected.observations) {
    const list = observationsByResource.get(obs.resourceId);
    if (list !== undefined) {
      list.push(obs);
    } else {
      observationsByResource.set(obs.resourceId, [obs]);
    }
  }

  const evidenceByResource = new Map<string, Evidence[]>();
  for (const ev of collected.evidence) {
    const list = evidenceByResource.get(ev.resourceId);
    if (list !== undefined) {
      list.push(ev);
    } else {
      evidenceByResource.set(ev.resourceId, [ev]);
    }
  }

  const resourceIds = [...observationsByResource.keys()].sort();
  const ec2Assessments: Ec2IncidentAssessment[] = [];

  for (const resourceId of resourceIds) {
    const resourceObs = observationsByResource.get(resourceId)!;
    const resourceEv = evidenceByResource.get(resourceId) ?? [];
    const intent =
      params.intentsByResourceId?.[resourceId] ??
      buildDefaultReadOnlyEc2Intent({
        accountAlias,
        region,
        resourceId,
        updatedAtUtc: resourceObs[0]!.eventAtUtc,
      });

    const assessment = evaluateEc2CreationIncident({
      observations: resourceObs,
      priorDuplicatesCollapsed: collected.duplicateEventsCollapsedByResourceId[resourceId] ?? 0,
      additionalEvidence: resourceEv,
      activitySnapshot: params.activityByResourceId?.[resourceId],
      intent,
      catalog: params.catalog,
      inventoryRecordedAtUtc,
      referenceUtc,
      horizonHours: params.horizonHours,
      maxObservationAgeSeconds: params.maxObservationAgeSeconds ?? 86_400,
      maxActivityAgeSeconds: params.maxActivityAgeSeconds,
    });
    ec2Assessments.push(assessment);
  }

  const seeded = includeSeededLambdaComparison
    ? buildScopedSeededLambdaComparison(accountAlias, referenceUtc)
    : null;

  const board = buildCommonIncidentBoard({
    accountAlias,
    accountMode,
    generatedAtUtc: referenceUtc,
    isSynthetic,
    ec2Assessments,
    lambdaAssessments: [],
    ...(seeded ? { extraEntries: [seeded.entry], extraEvidence: seeded.evidence } : {}),
    fundingForecast: params.fundingForecast ?? null,
  });

  const paidShadow = buildCommonIncidentBoard({
    accountAlias,
    accountMode: 'paid',
    generatedAtUtc: referenceUtc,
    isSynthetic,
    ec2Assessments,
    lambdaAssessments: [],
    ...(seeded ? { extraEntries: [seeded.entry], extraEvidence: seeded.evidence } : {}),
    fundingForecast: null,
  });

  const markdown = formatCommonIncidentBoardMarkdown({
    freeBoard: board,
    paidBoard: paidShadow,
  });

  const timingByResource: Ec2IngestionResourceTiming[] = ec2Assessments.map((assessment) => ({
    resourceId: assessment.inventoryItem.resourceId,
    firstEventAtUtc: assessment.inventoryItem.firstEventAtUtc,
    firstReceivedAtUtc: assessment.inventoryItem.firstReceivedAtUtc,
    inventoryRecordedAtUtc: assessment.inventoryItem.inventoryRecordedAtUtc,
    eventToArrivalSeconds: assessment.inventoryItem.timing.eventToArrivalSeconds,
    arrivalToInventorySeconds: assessment.inventoryItem.timing.arrivalToInventorySeconds,
    totalProcessingSeconds: assessment.inventoryItem.timing.totalProcessingSeconds,
    creatorAttributionStatus: assessment.inventoryItem.creatorAttribution.status,
  }));

  assertRedactedOutput(
    {
      board,
      ec2Assessments,
      timingByResource,
    },
    params.expectedAwsAccountId,
  );

  return {
    board,
    markdown,
    ec2Assessments,
    ingestionMetrics: {
      accountAlias,
      region,
      isSynthetic,
      eventsReceived: params.events.length,
      observationsAccepted: collected.observations.length,
      duplicateEventsCollapsed: collected.duplicateEventsCollapsed,
      ec2ResourcesTracked: ec2Assessments.length,
      seededLambdaComparisonIncluded: seeded !== null,
      timingByResource,
    },
    redactionCheck: {
      passed: true,
      rawIdentifiersFound: 0,
    },
    awsPermissionsDocumented: [...EC2_INGESTION_READ_ONLY_ACTIONS],
  };
}

export async function runEc2IngestionBoardDemo(): Promise<Ec2IngestionBoardReport> {
  const refUtc = '2026-12-18T22:16:00Z';
  const ec2Events = buildWinterFestEc2StateEvents();
  const duplicateRunning = {
    ...ec2Events.rehearsalEvents[1]!,
    id: 'eb-s01-rehearsal-running-duplicate-retry',
  };

  return ingestEc2EventBridgeToCommonBoard({
    accountAlias: WINTER_FEST_ACCOUNT,
    accountMode: 'free',
    region: WINTER_FEST_REGION,
    expectedAwsAccountId: '111122223333',
    isSynthetic: true,
    events: [...ec2Events.rehearsalEvents, duplicateRunning, ...ec2Events.protectedLiveEvents],
    instanceMappings: buildWinterFestEc2FixtureMappings(),
    receivedAtByEventId: {
      ...ec2Events.receivedAtByEventId,
      [duplicateRunning.id]: '2026-12-18T18:00:08Z',
    },
    defaultReceivedAtUtc: '2026-12-18T18:00:20Z',
    inventoryRecordedAtUtc: '2026-12-18T18:10:25Z',
    referenceUtc: refUtc,
    includeSeededLambdaComparison: true,
    activityByResourceId: {
      [REHEARSAL_EC2_RESOURCE_ID]: {
        schemaVersion: SCHEMA_VERSION_V1,
        accountAlias: WINTER_FEST_ACCOUNT,
        region: WINTER_FEST_REGION,
        resourceId: REHEARSAL_EC2_RESOURCE_ID,
        observedAtUtc: '2026-12-18T22:15:30Z',
        window: { startUtc: '2026-12-18T22:00:00Z', endUtc: '2026-12-18T22:15:00Z' },
        maxAgeSeconds: 900,
        averageCpuPercent: 0.4,
        networkBytesPerHour: 1024,
        sampleCount: 3,
        source: 'cloudwatch-ec2-metrics',
      },
    },
    intentsByResourceId: {
      [REHEARSAL_EC2_RESOURCE_ID]: {
        schemaVersion: SCHEMA_VERSION_V1,
        intentRevision: 1,
        accountAlias: WINTER_FEST_ACCOUNT,
        region: WINTER_FEST_REGION,
        resourceId: REHEARSAL_EC2_RESOURCE_ID,
        service: 'aws-ec2',
        protectionStatus: 'opted-in',
        protectedWindows: [{ startUtc: '2026-12-18T18:00:00Z', endUtc: '2026-12-18T21:00:00Z' }],
        plannedWorkWindows: [{ startUtc: '2026-12-18T16:00:00Z', endUtc: '2026-12-18T17:30:00Z' }],
        optedInActions: ['stop-ec2-instance'],
        expectedState: 'stopped',
        updatedBy: 'winter-fest-tech-lead',
        updatedAtUtc: '2026-12-18T15:00:00Z',
      },
      [LIVESTREAM_EC2_RESOURCE_ID]: {
        schemaVersion: SCHEMA_VERSION_V1,
        intentRevision: 1,
        accountAlias: WINTER_FEST_ACCOUNT,
        region: WINTER_FEST_REGION,
        resourceId: LIVESTREAM_EC2_RESOURCE_ID,
        service: 'aws-ec2',
        protectionStatus: 'protected',
        protectedWindows: [{ startUtc: '2026-12-18T18:00:00Z', endUtc: '2026-12-18T21:00:00Z' }],
        plannedWorkWindows: [],
        optedInActions: [],
        expectedState: 'running',
        updatedBy: 'winter-fest-tech-lead',
        updatedAtUtc: '2026-12-18T15:00:00Z',
      },
    },
  });
}
