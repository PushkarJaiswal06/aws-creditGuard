import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  AccountAliasSchema,
  AwsRegionSchema,
  ContractValidationError,
  CreatorAttributionSchema,
  Ec2InstanceSpecsSchema,
  Ec2InstanceStateSchema,
  NonEmptyIdSchema,
  SCHEMA_VERSION_V1,
  UtcTimestampSchema,
  canonicalJson,
  evaluateFreshness,
  parseEc2LifecycleObservation,
  parseEvidence,
  parseWithBoundary,
  type CreatorAttribution,
  type Ec2InstanceSpecs,
  type Ec2LifecycleObservation,
  type Evidence,
} from '@credit-guard/contracts';
import { normalizeAwsTimestampToUtcIso } from './lambda-config-client.js';

export const EventBridgeEc2StateChangeEventSchema = z
  .object({
    version: z.string().min(1).optional(),
    id: NonEmptyIdSchema,
    source: z.literal('aws.ec2'),
    'detail-type': z.literal('EC2 Instance State-change Notification'),
    account: z.string().regex(/^\d{12}$/, 'EventBridge account must be a 12-digit AWS account ID'),
    region: AwsRegionSchema,
    time: z.string().min(1),
    resources: z.array(z.string().min(1)).optional(),
    detail: z
      .object({
        'instance-id': z.string().regex(/^i-[a-f0-9]{8,17}$/, 'Expected valid EC2 instance ID'),
        state: Ec2InstanceStateSchema,
      })
      .strict(),
  })
  .strict();

export type EventBridgeEc2StateChangeEvent = z.infer<typeof EventBridgeEc2StateChangeEventSchema>;

export interface Ec2InstanceRegistryEntry {
  readonly rawInstanceId: string;
  readonly resourceId: string;
  readonly specs: Ec2InstanceSpecs;
}

/**
 * Narrow read-only boundary for optional EC2 Describe enrichment.
 *
 * NOTE on AWS EventBridge limitations: `EC2 Instance State-change Notification`
 * events omit `launchTime` / launch-epoch tokens (so multiple start/stop cycles on the
 * same instance ID cannot be disambiguated by EventBridge events alone), IAM creator
 * principal identity (requires CloudTrail correlation), and EBS `DeleteOnTermination`
 * or Elastic IP association updates (require EC2 `Describe*` calls).
 */
export class RecoverableEc2DescribeError extends Error {
  public readonly retryable = true;
  public readonly resourceId: string;
  public readonly state: Ec2LifecycleObservation['state'];
  public readonly region: string;

  public constructor(params: {
    readonly resourceId: string;
    readonly state: Ec2LifecycleObservation['state'];
    readonly region: string;
    readonly message: string;
  }) {
    super(params.message);
    this.name = 'RecoverableEc2DescribeError';
    this.resourceId = params.resourceId;
    this.state = params.state;
    this.region = params.region;
  }
}

function isTerminalEc2State(state: Ec2LifecycleObservation['state']): boolean {
  return state === 'terminated' || state === 'shutting-down';
}

export interface Ec2DescribeClient {
  describeInstance(input: {
    readonly region: string;
    readonly instanceId: string;
  }): Promise<Ec2InstanceSpecs | null>;
}

export interface CollectEc2CreationEventsParams {
  readonly events: readonly unknown[];
  readonly accountAlias: string;
  readonly region: string;
  readonly expectedAwsAccountId?: string;
  readonly instanceMappings: readonly Ec2InstanceRegistryEntry[];
  readonly describeClient?: Ec2DescribeClient;
  readonly allowUnmappedWithDescribe?: boolean;
  readonly receivedAtByEventId?: Readonly<Record<string, string>>;
  readonly defaultReceivedAtUtc: string;
  readonly evaluatedAtUtc?: string;
  readonly maxObservationAgeSeconds?: number;
  readonly creatorAttributionByEventId?: Readonly<Record<string, CreatorAttribution>>;
  readonly isSynthetic?: boolean;
}

export function pseudonymizeEc2InstanceId(
  accountAlias: string,
  region: string,
  rawInstanceId: string,
): string {
  const digest = createHash('sha256')
    .update(canonicalJson({ accountAlias, region, rawInstanceId }))
    .digest('hex')
    .slice(0, 16);
  return `ec2:inst-${digest}`;
}

export interface Ec2LifecycleCollectionResult {
  readonly schemaVersion: typeof SCHEMA_VERSION_V1;
  readonly accountAlias: string;
  readonly region: string;
  readonly observations: readonly Ec2LifecycleObservation[];
  readonly evidence: readonly Evidence[];
  readonly duplicateEventsCollapsed: number;
  readonly duplicateEventsCollapsedByResourceId: Readonly<Record<string, number>>;
  readonly isSynthetic: boolean;
}

function sha256Hex(payload: unknown): string {
  return createHash('sha256').update(canonicalJson(payload)).digest('hex');
}

function validateEventBridgeResourcesScope(event: EventBridgeEc2StateChangeEvent): void {
  if (!event.resources || event.resources.length === 0) {
    return;
  }
  const instanceId = event.detail['instance-id'];
  for (const resArn of event.resources) {
    const match =
      /^arn:aws[a-z-]*:ec2:([a-z0-9-]+):(\d{12}):instance\/(i-[a-f0-9]{8,17})$/.exec(resArn);
    if (!match) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'ScopeMismatch',
        'Malformed EC2 instance ARN in EventBridge resources array',
        [{ path: 'resources', message: 'Expected valid EC2 instance ARN in resources' }],
      );
    }
    const arnRegion = match[1];
    const arnAccount = match[2];
    const arnInstanceId = match[3];
    if (
      arnRegion !== event.region ||
      arnAccount !== event.account ||
      arnInstanceId !== instanceId
    ) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'ScopeMismatch',
        'EventBridge resources ARN does not match envelope region, account, or instance-id',
        [
          {
            path: 'resources',
            message: 'EventBridge resource ARN must match envelope account, region, and detail.instance-id',
          },
        ],
      );
    }
  }
}

export function createFixtureEc2DescribeClient(
  specsByInstanceId: Readonly<Record<string, Ec2InstanceSpecs>>,
): Ec2DescribeClient {
  return {
    async describeInstance(input): Promise<Ec2InstanceSpecs | null> {
      return specsByInstanceId[input.instanceId] ?? null;
    },
  };
}

export async function collectEc2CreationEvents(
  params: CollectEc2CreationEventsParams,
): Promise<Ec2LifecycleCollectionResult> {
  const accountAlias = parseWithBoundary('accountAlias', AccountAliasSchema, params.accountAlias);
  const region = parseWithBoundary('region', AwsRegionSchema, params.region);
  const defaultReceivedAtUtc = parseWithBoundary(
    'defaultReceivedAtUtc',
    UtcTimestampSchema,
    params.defaultReceivedAtUtc,
  );
  const evaluatedAtOverride =
    params.evaluatedAtUtc !== undefined
      ? parseWithBoundary('evaluatedAtUtc', UtcTimestampSchema, params.evaluatedAtUtc)
      : null;
  const maxObservationAgeSeconds = params.maxObservationAgeSeconds ?? 900;
  if (!Number.isFinite(maxObservationAgeSeconds) || maxObservationAgeSeconds < 0) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'CollectEc2CreationEventsParams',
      'maxObservationAgeSeconds must be a finite non-negative number',
      [{ path: 'maxObservationAgeSeconds', message: 'Invalid maxObservationAgeSeconds' }],
    );
  }
  const expectedAwsAccountId =
    params.expectedAwsAccountId !== undefined
      ? parseWithBoundary(
          'expectedAwsAccountId',
          z.string().regex(/^\d{12}$/, 'expectedAwsAccountId must be a 12-digit AWS account ID'),
          params.expectedAwsAccountId,
        )
      : undefined;
  const isSynthetic = params.isSynthetic ?? true;
  if (!isSynthetic && expectedAwsAccountId === undefined) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'ScopeMismatch',
      'expectedAwsAccountId is required for non-synthetic live EC2 event collection',
      [
        {
          path: 'expectedAwsAccountId',
          message: 'Trusted AWS account binding is required for live EC2 input',
        },
      ],
    );
  }

  const rawInstanceIdSchema = z
    .string()
    .regex(/^i-[a-f0-9]{8,17}$/, 'Expected valid EC2 instance ID in instanceMappings');
  const mappingByRawId = new Map<string, Ec2InstanceRegistryEntry>();
  const mappingByResourceId = new Map<string, string>();
  for (const entry of params.instanceMappings) {
    const validatedRawId = parseWithBoundary('rawInstanceId', rawInstanceIdSchema, entry.rawInstanceId);
    if (mappingByRawId.has(validatedRawId)) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'Ec2InstanceRegistry',
        'Duplicate rawInstanceId entry in instanceMappings',
        [{ path: 'instanceMappings', message: 'Duplicate rawInstanceId entries are not allowed' }],
      );
    }
    const validatedResourceId = parseWithBoundary('resourceId', NonEmptyIdSchema, entry.resourceId);
    if (
      /(?<!\d)\d{12}(?!\d)/.test(validatedResourceId) ||
      /arn:aws[a-z-]*:/i.test(validatedResourceId) ||
      /\bi-[a-f0-9]{8,17}\b/i.test(validatedResourceId)
    ) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'Ec2InstanceRegistry',
        'Redacted resourceId alias must not contain raw 12-digit AWS account IDs, ARNs, or i- instance IDs',
        [{ path: 'instanceMappings.resourceId', message: 'Raw AWS identifier not allowed in alias' }],
      );
    }
    if (mappingByResourceId.has(validatedResourceId)) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'Ec2InstanceRegistry',
        'Ambiguous instanceMappings: distinct rawInstanceIds must map to unique redacted resourceId aliases',
        [{ path: 'instanceMappings.resourceId', message: 'Duplicate resourceId alias mapping' }],
      );
    }
    const parsedSpecs = parseWithBoundary('Ec2InstanceSpecs', Ec2InstanceSpecsSchema, entry.specs);
    mappingByRawId.set(validatedRawId, {
      rawInstanceId: validatedRawId,
      resourceId: validatedResourceId,
      specs: parsedSpecs,
    });
    mappingByResourceId.set(validatedResourceId, validatedRawId);
  }

  let expectedBatchAccount: string | null = expectedAwsAccountId ?? null;
  const seenByEventId = new Map<string, string>();
  const seenByTransitionKey = new Map<string, string>();
  const observations: Ec2LifecycleObservation[] = [];
  const evidence: Evidence[] = [];
  let duplicateEventsCollapsed = 0;
  const duplicateEventsCollapsedByResourceId: Record<string, number> = {};

  for (const rawEvent of params.events) {
    const event = parseWithBoundary(
      'EventBridgeEc2StateChangeEvent',
      EventBridgeEc2StateChangeEventSchema,
      rawEvent,
    );

    if (event.region !== region) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'ScopeMismatch',
        `EventBridge event region '${event.region}' does not match expected scope region '${region}'`,
        [{ path: 'region', message: 'EC2 event region mismatch' }],
      );
    }
    if (expectedBatchAccount === null) {
      expectedBatchAccount = event.account;
    } else if (event.account !== expectedBatchAccount) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'ScopeMismatch',
        'EventBridge event AWS account ID does not match expected scope account',
        [{ path: 'account', message: 'EC2 event account mismatch' }],
      );
    }
    validateEventBridgeResourcesScope(event);

    const eventAtUtc = normalizeAwsTimestampToUtcIso(event.time);
    if (eventAtUtc === null) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'EventBridgeEc2StateChangeEvent',
        `Malformed EventBridge event timestamp '${event.time}'`,
        [{ path: 'time', message: 'Expected valid ISO-8601 timestamp with timezone' }],
      );
    }

    const rawInstanceId = event.detail['instance-id'];
    const mapped = mappingByRawId.get(rawInstanceId);
    const canDynamicDescribe =
      mapped === undefined &&
      Boolean(params.allowUnmappedWithDescribe) &&
      params.describeClient !== undefined;
    if (!mapped && !canDynamicDescribe) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'ScopeMismatch',
        'EventBridge EC2 event instance ID is outside the registered redacted resource scope',
        [{ path: 'detail.instance-id', message: 'Unmapped EC2 instance ID' }],
      );
    }

    const resourceId =
      mapped?.resourceId ?? pseudonymizeEc2InstanceId(accountAlias, region, rawInstanceId);
    const fallbackSpecs: Ec2InstanceSpecs | null = mapped?.specs ?? null;
    const receivedAtUtc = parseWithBoundary(
      'receivedAtUtc',
      UtcTimestampSchema,
      params.receivedAtByEventId?.[event.id] ?? defaultReceivedAtUtc,
    );

    const rawCreator = params.creatorAttributionByEventId?.[event.id] ?? {
      status: 'unknown',
      principalAlias: null,
      evidenceRef: null,
    };
    const creatorAttribution = parseWithBoundary(
      'CreatorAttribution',
      CreatorAttributionSchema,
      rawCreator,
    );

    // Deduplicate BEFORE invoking optional Describe enrichment so retried or duplicate
    // EventBridge deliveries never multiply read API calls.
    const eventFingerprint = canonicalJson({
      accountAlias,
      region,
      rawAccount: event.account,
      resourceId,
      state: event.detail.state,
      eventAtUtc,
      receivedAtUtc,
      mappedSpecs: fallbackSpecs,
      creatorAttribution,
      resourcesCount: event.resources?.length ?? 0,
    });

    const existingEventFp = seenByEventId.get(event.id);
    if (existingEventFp !== undefined) {
      if (existingEventFp !== eventFingerprint) {
        throw new ContractValidationError(
          'INVALID_CONTRACT',
          'EventBridgeEc2StateChangeEvent',
          `Conflicting EC2 event payload detected for duplicate sourceEventId '${event.id}'`,
          [{ path: 'id', message: 'Duplicate event ID with differing payload' }],
        );
      }
      duplicateEventsCollapsed += 1;
      duplicateEventsCollapsedByResourceId[resourceId] =
        (duplicateEventsCollapsedByResourceId[resourceId] ?? 0) + 1;
      continue;
    }

    const transitionKey = canonicalJson({
      accountAlias,
      region,
      resourceId,
      state: event.detail.state,
      eventAtUtc,
    });
    const transitionFingerprint = canonicalJson({
      rawAccount: event.account,
      mappedSpecs: fallbackSpecs,
      creatorAttribution,
    });
    const existingTransitionFp = seenByTransitionKey.get(transitionKey);
    if (existingTransitionFp !== undefined) {
      if (existingTransitionFp !== transitionFingerprint) {
        throw new ContractValidationError(
          'INVALID_CONTRACT',
          'EventBridgeEc2StateChangeEvent',
          `Conflicting duplicate EC2 lifecycle transition detected for '${resourceId}' (${event.detail.state} @ ${eventAtUtc})`,
          [{ path: 'detail', message: 'Distinct event IDs conflict on the same lifecycle transition' }],
        );
      }
      seenByEventId.set(event.id, eventFingerprint);
      duplicateEventsCollapsed += 1;
      duplicateEventsCollapsedByResourceId[resourceId] =
        (duplicateEventsCollapsedByResourceId[resourceId] ?? 0) + 1;
      continue;
    }

    const describedSpecs = params.describeClient
      ? await params.describeClient.describeInstance({ region, instanceId: rawInstanceId })
      : null;
    let specsCandidate: unknown = describedSpecs ?? fallbackSpecs;
    let missingTerminalDescribe = false;
    if (describedSpecs === null && fallbackSpecs === null) {
      if (!isTerminalEc2State(event.detail.state)) {
        throw new RecoverableEc2DescribeError({
          resourceId,
          state: event.detail.state,
          region,
          message: `Recoverable EC2 Describe miss: instance '${resourceId}' in non-terminal state '${event.detail.state}' was not returned by Describe in region '${region}'`,
        });
      }
      missingTerminalDescribe = true;
      specsCandidate = {
        instanceType: 'unknown-instance-type',
        operatingSystem: 'Linux',
        tenancy: 'shared',
        rootDeviceType: 'unknown',
        attachedEbsGb: 0,
        ebsVolumeType: 'unknown',
        ebsDetailsComplete: false,
        stopProtectionKnown: false,
        specsWarnings: [
          `EC2 instance was already absent during DescribeInstances for terminal state '${event.detail.state}'. Known: redacted scope, state='${event.detail.state}', UTC event/arrival timestamps. Unknown: instanceType, operatingSystem, tenancy, rootDeviceType, attached EBS volumes/type, Elastic IP count, managed-group status, and stop-protection attributes.`,
        ],
        elasticIpCount: 0,
        stopProtectionEnabled: false,
        managedByGroup: false,
      };
    }
    const specs = parseWithBoundary('Ec2InstanceSpecs', Ec2InstanceSpecsSchema, specsCandidate);

    seenByEventId.set(event.id, eventFingerprint);
    seenByTransitionKey.set(transitionKey, transitionFingerprint);

    const obsId = `obs-ec2-${sha256Hex({
      accountAlias,
      region,
      resourceId,
      state: event.detail.state,
      eventAtUtc,
    }).slice(0, 20)}`;

    const obs = parseEc2LifecycleObservation({
      schemaVersion: SCHEMA_VERSION_V1,
      observationKind: 'lifecycle',
      observationId: obsId,
      sourceEventId: event.id,
      source: 'eventbridge-ec2-state',
      accountAlias,
      region,
      service: 'aws-ec2',
      resourceId,
      state: event.detail.state,
      eventAtUtc,
      receivedAtUtc,
      instanceSpecs: specs,
      creatorAttribution,
      evidenceRefs: [`eb:aws.ec2:${event.id}`],
      isSynthetic,
    });

    const evaluatedAtUtc = evaluatedAtOverride ?? receivedAtUtc;
    const freshness = evaluateFreshness(eventAtUtc, evaluatedAtUtc, maxObservationAgeSeconds);
    const rawLagSeconds = Math.floor((Date.parse(receivedAtUtc) - Date.parse(eventAtUtc)) / 1000);
    const lagDescription =
      rawLagSeconds < 0 ? `clock-skew ${rawLagSeconds}s` : `${rawLagSeconds}s lag`;

    const evd = parseEvidence({
      schemaVersion: SCHEMA_VERSION_V1,
      evidenceId: `evd-ec2-${sha256Hex({ obsId, eventAtUtc, evaluatedAtUtc }).slice(0, 16)}`,
      accountAlias,
      region,
      resourceId,
      kind: 'ec2-lifecycle',
      sourceObservationIds: [obsId],
      summary: `EC2 lifecycle state '${event.detail.state}' (${specs.instanceType}, rootDevice=${specs.rootDeviceType}, creator=${creatorAttribution.status}${missingTerminalDescribe ? ', describeMetadata=absent-terminal' : ''}) observed at ${eventAtUtc}, arrived ${receivedAtUtc} (${lagDescription}, freshness=${freshness.status})`,
      measuredValue: event.detail.state,
      unit: 'instance-state',
      window: null,
      freshness,
      redactionLevel: 'redacted-alias',
    });

    observations.push(obs);
    evidence.push(evd);
  }

  return {
    schemaVersion: SCHEMA_VERSION_V1,
    accountAlias,
    region,
    observations,
    evidence,
    duplicateEventsCollapsed,
    duplicateEventsCollapsedByResourceId,
    isSynthetic,
  };
}

export const REHEARSAL_EC2_RAW_ID = 'i-0a1b2c3d4e5f60001';
export const LIVESTREAM_EC2_RAW_ID = 'i-0a1b2c3d4e5f60002';
export const REHEARSAL_EC2_RESOURCE_ID = 'ec2:winter-fest-rehearsal-transcoder';
export const LIVESTREAM_EC2_RESOURCE_ID = 'ec2:winter-fest-livestream-ingest';

export function buildWinterFestEc2FixtureMappings(): Ec2InstanceRegistryEntry[] {
  return [
    {
      rawInstanceId: REHEARSAL_EC2_RAW_ID,
      resourceId: REHEARSAL_EC2_RESOURCE_ID,
      specs: {
        instanceType: 't3.medium',
        operatingSystem: 'Linux',
        tenancy: 'shared',
        rootDeviceType: 'ebs',
        attachedEbsGb: 50,
        ebsVolumeType: 'gp3',
        elasticIpCount: 1,
        stopProtectionEnabled: false,
        managedByGroup: false,
      },
    },
    {
      rawInstanceId: LIVESTREAM_EC2_RAW_ID,
      resourceId: LIVESTREAM_EC2_RESOURCE_ID,
      specs: {
        instanceType: 'm6i.large',
        operatingSystem: 'Linux',
        tenancy: 'shared',
        rootDeviceType: 'ebs',
        attachedEbsGb: 100,
        ebsVolumeType: 'gp3',
        elasticIpCount: 1,
        stopProtectionEnabled: true,
        managedByGroup: false,
      },
    },
  ];
}

export function buildWinterFestEc2StateEvents(): {
  readonly rehearsalEvents: EventBridgeEc2StateChangeEvent[];
  readonly protectedLiveEvents: EventBridgeEc2StateChangeEvent[];
  readonly receivedAtByEventId: Record<string, string>;
} {
  return {
    rehearsalEvents: [
      {
        version: '0',
        id: 'eb-s01-rehearsal-launch-1',
        source: 'aws.ec2',
        'detail-type': 'EC2 Instance State-change Notification',
        account: '111122223333',
        region: 'us-east-1',
        time: '2026-12-18T18:00:00Z',
        resources: [`arn:aws:ec2:us-east-1:111122223333:instance/${REHEARSAL_EC2_RAW_ID}`],
        detail: {
          'instance-id': REHEARSAL_EC2_RAW_ID,
          state: 'pending',
        },
      },
      {
        version: '0',
        id: 'eb-s01-rehearsal-running-1',
        source: 'aws.ec2',
        'detail-type': 'EC2 Instance State-change Notification',
        account: '111122223333',
        region: 'us-east-1',
        time: '2026-12-18T18:00:05Z',
        resources: [`arn:aws:ec2:us-east-1:111122223333:instance/${REHEARSAL_EC2_RAW_ID}`],
        detail: {
          'instance-id': REHEARSAL_EC2_RAW_ID,
          state: 'running',
        },
      },
    ],
    protectedLiveEvents: [
      {
        version: '0',
        id: 'eb-s01-live-running-1',
        source: 'aws.ec2',
        'detail-type': 'EC2 Instance State-change Notification',
        account: '111122223333',
        region: 'us-east-1',
        time: '2026-12-18T18:10:00Z',
        resources: [`arn:aws:ec2:us-east-1:111122223333:instance/${LIVESTREAM_EC2_RAW_ID}`],
        detail: {
          'instance-id': LIVESTREAM_EC2_RAW_ID,
          state: 'running',
        },
      },
    ],
    receivedAtByEventId: {
      'eb-s01-rehearsal-launch-1': '2026-12-18T18:00:02Z',
      'eb-s01-rehearsal-running-1': '2026-12-18T18:00:07Z',
      'eb-s01-live-running-1': '2026-12-18T18:10:02Z',
    },
  };
}
