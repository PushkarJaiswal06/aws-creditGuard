import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ContractValidationError, SCHEMA_VERSION_V1 } from '@credit-guard/contracts';
import {
  DescribeAddressesCommand,
  DescribeInstanceAttributeCommand,
  DescribeInstancesCommand,
  DescribeVolumesCommand,
  EC2Client,
  LIVESTREAM_EC2_RESOURCE_ID,
  REHEARSAL_EC2_RAW_ID,
  REHEARSAL_EC2_RESOURCE_ID,
  buildWinterFestEc2FixtureMappings,
  buildWinterFestEc2StateEvents,
  collectEc2CreationEvents,
  createAwsSdkEc2DescribeClient,
  pseudonymizeEc2InstanceId,
  type Ec2DescribeClient,
} from '@credit-guard/collectors';
import {
  EC2_INGESTION_READ_ONLY_ACTIONS,
  EC2_PRICE_CATALOG_V1,
  evaluateEc2CreationIncident,
  ingestEc2EventBridgeToCommonBoard,
  runEc2IngestionBoardDemo,
  type Ec2IngestionEmittedRecord,
} from '@credit-guard/estimator';
import {
  EXPLICIT_DENY_MUTATING_ACTIONS,
  READ_ONLY_INGESTION_EC2_ACTIONS,
  READ_ONLY_INGESTION_STS_ACTIONS,
  synthCreditGuardEc2IngestionTemplate,
} from '@credit-guard/infra';

describe('Read-only EC2 EventBridge ingestion, scoped inventory, redaction, and offline CDK synth (FR-03, FR-10, FR-24)', () => {
  const accountAlias = 'pilot-east-account';
  const region = 'us-east-1';
  const awsAccountId = '111122223333';

  function makeFakeScopedEc2Client(opts?: {
    readonly stsAccount?: string;
    readonly clientRegion?: string;
    readonly includeSensitiveTag?: boolean;
    readonly extraTags?: ReadonlyArray<{ readonly Key: string; readonly Value: string }>;
    readonly volumes?: ReadonlyArray<{
      readonly VolumeId: string;
      readonly Size?: number;
      readonly VolumeType?: string;
    }>;
    readonly blockDeviceMappings?: ReadonlyArray<{ readonly Ebs: { readonly VolumeId: string } }>;
    readonly disableApiStopValue?: boolean | 'omit';
    readonly rootDeviceType?: 'ebs' | 'instance-store';
    readonly emptyDescribeReservations?: boolean;
    readonly describeInstancesError?: Error & { readonly Code?: string };
  }): {
    readonly sdkClient: EC2Client;
    readonly stsFactory: () => { getCallerIdentity: () => Promise<{ Account: string }> };
    readonly commandsSent: string[];
  } {
    const commandsSent: string[] = [];
    const effectiveRegion = opts?.clientRegion ?? region;
    const sdkClient = new EC2Client({
      region: effectiveRegion,
      credentials: {
        accessKeyId: 'AKIAEXAMPLE1234567890',
        secretAccessKey: 'synthetic-secret-key-not-real',
      },
    });
    const blockDeviceMappings = opts?.blockDeviceMappings ?? [
      { Ebs: { VolumeId: 'vol-0a1b2c3d4e5f00001' } },
    ];
    const volumes = opts?.volumes ?? [
      { VolumeId: 'vol-0a1b2c3d4e5f00001', Size: 50, VolumeType: 'gp3' },
    ];
    (sdkClient as unknown as { send: (cmd: unknown) => Promise<unknown> }).send = async (cmd) => {
      const name = (cmd as { constructor?: { name?: string } })?.constructor?.name ?? 'Unknown';
      commandsSent.push(name);
      if (cmd instanceof DescribeInstancesCommand || name.startsWith('DescribeInstancesCommand')) {
        if (opts?.describeInstancesError) {
          throw opts.describeInstancesError;
        }
        if (opts?.emptyDescribeReservations) {
          return { Reservations: [] };
        }
        return {
          Reservations: [
            {
              Instances: [
                {
                  InstanceId: REHEARSAL_EC2_RAW_ID,
                  InstanceType: 't3.medium',
                  PlatformDetails: 'Linux/UNIX',
                  Placement: { Tenancy: 'shared' },
                  RootDeviceType: opts?.rootDeviceType ?? 'ebs',
                  BlockDeviceMappings: blockDeviceMappings,
                  NetworkInterfaces: [{ Association: { PublicIp: '198.51.100.10' } }],
                  Tags: [
                    { Key: 'credit-guard:env', Value: 'rehearsal' },
                    ...(opts?.includeSensitiveTag
                      ? [
                          {
                            Key: 'owner-arn',
                            Value: `arn:aws:iam::${awsAccountId}:user/leak-attempt`,
                          },
                          {
                            Key: 'raw-ref',
                            Value: `${REHEARSAL_EC2_RAW_ID}`,
                          },
                        ]
                      : []),
                    ...(opts?.extraTags ?? []),
                  ],
                },
              ],
            },
          ],
        };
      }
      if (cmd instanceof DescribeVolumesCommand || name.startsWith('DescribeVolumesCommand')) {
        return {
          Volumes: volumes,
        };
      }
      if (
        cmd instanceof DescribeInstanceAttributeCommand ||
        name.startsWith('DescribeInstanceAttributeCommand')
      ) {
        if (opts?.disableApiStopValue === 'omit') {
          return {};
        }
        return { DisableApiStop: { Value: opts?.disableApiStopValue ?? false } };
      }
      if (cmd instanceof DescribeAddressesCommand || name.startsWith('DescribeAddressesCommand')) {
        return { Addresses: [{ PublicIp: '198.51.100.10' }] };
      }
      throw new Error(`Unexpected command: ${name}`);
    };
    return {
      sdkClient,
      stsFactory: () => ({
        getCallerIdentity: async () => ({ Account: opts?.stsAccount ?? awsAccountId }),
      }),
      commandsSent,
    };
  }

  it('rejects missing/wrong account, cross-account batches, wrong region, and mismatched EventBridge resource ARNs before calling EC2 Describe', async () => {
    const events = buildWinterFestEc2StateEvents();
    const mappings = buildWinterFestEc2FixtureMappings();
    let describeCalls = 0;
    const spyDescribe: Ec2DescribeClient = {
      async describeInstance() {
        describeCalls += 1;
        return mappings[0]!.specs;
      },
    };

    // 1. Live ingestion (isSynthetic: false) without expectedAwsAccountId -> fails before Describe
    await expect(
      ingestEc2EventBridgeToCommonBoard({
        accountAlias,
        accountMode: 'free',
        region,
        isSynthetic: false,
        events: events.rehearsalEvents,
        instanceMappings: mappings,
        describeClient: spyDescribe,
        defaultReceivedAtUtc: '2026-12-18T18:00:20Z',
        inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
        referenceUtc: '2026-12-18T18:00:30Z',
      }),
    ).rejects.toThrow(ContractValidationError);
    expect(describeCalls).toBe(0);

    // 2. Wrong expectedAwsAccountId -> fails before Describe
    await expect(
      ingestEc2EventBridgeToCommonBoard({
        accountAlias,
        accountMode: 'free',
        region,
        expectedAwsAccountId: '999988887777',
        isSynthetic: false,
        events: events.rehearsalEvents,
        instanceMappings: mappings,
        describeClient: spyDescribe,
        defaultReceivedAtUtc: '2026-12-18T18:00:20Z',
        inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
        referenceUtc: '2026-12-18T18:00:30Z',
      }),
    ).rejects.toThrow(ContractValidationError);
    expect(describeCalls).toBe(0);

    // 3. Wrong region -> fails before Describe
    await expect(
      ingestEc2EventBridgeToCommonBoard({
        accountAlias,
        accountMode: 'free',
        region: 'us-west-2',
        expectedAwsAccountId: awsAccountId,
        isSynthetic: false,
        events: events.rehearsalEvents,
        instanceMappings: mappings,
        describeClient: spyDescribe,
        defaultReceivedAtUtc: '2026-12-18T18:00:20Z',
        inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
        referenceUtc: '2026-12-18T18:00:30Z',
      }),
    ).rejects.toThrow(ContractValidationError);
    expect(describeCalls).toBe(0);

    // 4. Cross-account second event or mismatched resources ARN -> fails before Describe
    const mismatchedArnEvent = {
      ...events.rehearsalEvents[0]!,
      resources: [`arn:aws:ec2:us-west-2:${awsAccountId}:instance/${REHEARSAL_EC2_RAW_ID}`],
    };
    await expect(
      ingestEc2EventBridgeToCommonBoard({
        accountAlias,
        accountMode: 'free',
        region,
        expectedAwsAccountId: awsAccountId,
        isSynthetic: false,
        events: [mismatchedArnEvent],
        instanceMappings: mappings,
        describeClient: spyDescribe,
        defaultReceivedAtUtc: '2026-12-18T18:00:20Z',
        inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
        referenceUtc: '2026-12-18T18:00:30Z',
      }),
    ).rejects.toThrow(ContractValidationError);
    expect(describeCalls).toBe(0);

    // 5. AWS SDK EC2 adapter fails closed on STS account mismatch or EC2Client region mismatch BEFORE send
    const wrongSts = makeFakeScopedEc2Client({ stsAccount: '999988887777' });
    const badStsAdapter = createAwsSdkEc2DescribeClient({
      region,
      expectedAwsAccountId: awsAccountId,
      sdkClient: wrongSts.sdkClient,
      stsClientFactory: wrongSts.stsFactory,
    });
    await expect(
      badStsAdapter.describeInstance({ region, instanceId: REHEARSAL_EC2_RAW_ID }),
    ).rejects.toThrow(ContractValidationError);
    expect(wrongSts.commandsSent).toHaveLength(0);

    const wrongRegionSdk = makeFakeScopedEc2Client({ clientRegion: 'us-west-2' });
    const badRegionAdapter = createAwsSdkEc2DescribeClient({
      region,
      expectedAwsAccountId: awsAccountId,
      sdkClient: wrongRegionSdk.sdkClient,
      stsClientFactory: wrongRegionSdk.stsFactory,
    });
    await expect(
      badRegionAdapter.describeInstance({ region, instanceId: REHEARSAL_EC2_RAW_ID }),
    ).rejects.toThrow(ContractValidationError);
    expect(wrongRegionSdk.commandsSent).toHaveLength(0);
  });

  it('collapses duplicate EventBridge deliveries before EC2 Describe, captures exact UTC timings, redacts sensitive IDs, and keeps seeded Lambda comparison synthetic', async () => {
    const events = buildWinterFestEc2StateEvents();
    const fakeSdk = makeFakeScopedEc2Client({ includeSensitiveTag: true });
    const ec2Adapter = createAwsSdkEc2DescribeClient({
      region,
      expectedAwsAccountId: awsAccountId,
      sdkClient: fakeSdk.sdkClient,
      stsClientFactory: fakeSdk.stsFactory,
    });

    const dupSameId = { ...events.rehearsalEvents[1]! };
    const dupDistinctId = {
      ...events.rehearsalEvents[1]!,
      id: 'eb-s01-rehearsal-running-retry-2',
    };

    const result = await ingestEc2EventBridgeToCommonBoard({
      accountAlias,
      accountMode: 'free',
      region,
      expectedAwsAccountId: awsAccountId,
      isSynthetic: false,
      events: [
        events.rehearsalEvents[0]!,
        events.rehearsalEvents[1]!,
        dupSameId,
        dupDistinctId,
      ],
      describeClient: ec2Adapter,
      allowUnmappedWithDescribe: true,
      receivedAtByEventId: {
        ...events.receivedAtByEventId,
        [dupDistinctId.id]: '2026-12-18T18:00:07Z',
      },
      defaultReceivedAtUtc: '2026-12-18T18:00:20Z',
      inventoryRecordedAtUtc: '2026-12-18T18:00:20Z',
      referenceUtc: '2026-12-18T18:00:30Z',
      includeSeededLambdaComparison: true,
    });

    // Only 2 unique transitions (pending + running) called Describe (4 Describe calls per transition = 8, not 16)
    expect(result.ingestionMetrics.eventsReceived).toBe(4);
    expect(result.ingestionMetrics.observationsAccepted).toBe(2);
    expect(result.ingestionMetrics.duplicateEventsCollapsed).toBe(2);
    expect(fakeSdk.commandsSent).toHaveLength(8);

    // Timing verification: pending at 18:00:00Z, received 18:00:02Z (2s), inventory 18:00:20Z (18s -> total 20s)
    expect(result.ingestionMetrics.timingByResource).toHaveLength(1);
    const timing = result.ingestionMetrics.timingByResource[0]!;
    expect(timing.firstEventAtUtc).toBe('2026-12-18T18:00:00.000Z');
    expect(timing.firstReceivedAtUtc).toBe('2026-12-18T18:00:02Z');
    expect(timing.inventoryRecordedAtUtc).toBe('2026-12-18T18:00:20Z');
    expect(timing.eventToArrivalSeconds).toBe(2);
    expect(timing.arrivalToInventorySeconds).toBe(18);
    expect(timing.totalProcessingSeconds).toBe(20);
    expect(timing.creatorAttributionStatus).toBe('unknown');

    // Redaction check: zero raw account IDs, ARNs, or i- IDs anywhere in board, assessments, or markdown
    expect(result.redactionCheck).toEqual({ passed: true, rawIdentifiersFound: 0 });
    const fullText = `${JSON.stringify(result.board)}\n${result.markdown}`;
    expect(fullText).not.toContain(awsAccountId);
    expect(fullText).not.toContain(REHEARSAL_EC2_RAW_ID);
    expect(fullText).not.toContain('arn:aws:');

    // Mixed board invariants: real EC2 row ($0.05/hr) + synthetic seeded Lambda comparison (excluded from real burn)
    expect(result.board.reportOrigin).toBe('mixed-real-and-synthetic');
    expect(result.board.summary.totalIncidents).toBe(1);
    expect(result.board.summary.realIncidentCount).toBe(1);
    expect(result.board.summary.syntheticIncidentCount).toBe(0);
    expect(result.board.summary.replayComparisonCount).toBe(1);
    expect(result.board.summary.totalObservedHourlyBurnUsd.displayUsd).toBe('0.05');

    const replayRow = result.board.items.find((i) => i.signalSource === 'synthetic-replay');
    expect(replayRow?.isSynthetic).toBe(true);
    expect(replayRow?.dataOrigin).toBe('synthetic');
    expect(replayRow?.status).toBe('open');
    expect(replayRow?.pendingDecision.action).toBeNull();
    expect(replayRow?.pendingDecision.approvalClassification).toBe('simulated-non-actionable');

    // Offline CLI ingestion fixture demo passes end-to-end as well
    const demoReport = await runEc2IngestionBoardDemo();
    expect(demoReport.board.reportOrigin).toBe('synthetic-fixture');
    expect(demoReport.ingestionMetrics.duplicateEventsCollapsed).toBe(1);
    expect(demoReport.ingestionMetrics.ec2ResourcesTracked).toBe(2);
    expect(demoReport.awsPermissionsDocumented).toEqual([...EC2_INGESTION_READ_ONLY_ACTIONS]);
    expect(demoReport.board.items.some((i) => i.resourceId === REHEARSAL_EC2_RESOURCE_ID)).toBe(true);
    expect(demoReport.board.items.some((i) => i.resourceId === LIVESTREAM_EC2_RESOURCE_ID)).toBe(
      true,
    );
  });

  it('synthesizes least-privilege read-only EventBridge CDK template offline and rejects invalid stack scope', () => {
    expect(() =>
      synthCreditGuardEc2IngestionTemplate({
        accountAlias,
        expectedAwsAccountId: 'not-12-digits',
        region,
      }),
    ).toThrow(ContractValidationError);

    const template = synthCreditGuardEc2IngestionTemplate({
      accountAlias,
      expectedAwsAccountId: awsAccountId,
      region,
    }) as {
      Resources: Record<
        string,
        {
          Type: string;
          Properties: Record<string, unknown>;
        }
      >;
    };

    const resources = Object.values(template.Resources);
    const rules = resources.filter((r) => r.Type === 'AWS::Events::Rule');
    const queues = resources.filter((r) => r.Type === 'AWS::SQS::Queue');
    const fns = resources.filter((r) => r.Type === 'AWS::Lambda::Function');
    const policies = resources.filter((r) => r.Type === 'AWS::IAM::Policy');

    expect(rules).toHaveLength(1);
    expect(rules[0]!.Properties['EventPattern']).toMatchObject({
      source: ['aws.ec2'],
      'detail-type': ['EC2 Instance State-change Notification'],
      account: [awsAccountId],
    });
    expect(queues).toHaveLength(1);
    expect(fns).toHaveLength(1);
    expect(fns[0]!.Properties['Handler']).toBe('index.handler');
    expect(fns[0]!.Properties['Runtime']).toBe('nodejs22.x');
    const codeProp = fns[0]!.Properties['Code'] as Record<string, unknown>;
    expect(codeProp['ZipFile']).toBeUndefined();
    expect(codeProp['S3Bucket']).toBeDefined();
    expect(codeProp['S3Key']).toBeDefined();
    expect(fns[0]!.Properties['ReservedConcurrentExecutions']).toBe(5);

    const envVars = (fns[0]!.Properties['Environment'] as { Variables: Record<string, string> })
      .Variables;
    expect(envVars['CREDIT_GUARD_SYNTHETIC_MODE']).toBe('false');
    expect(envVars['CREDIT_GUARD_DRY_RUN']).toBe('true');
    expect(envVars['CREDIT_GUARD_EXPECTED_ACCOUNT_ID']).toBe(awsAccountId);
    expect(envVars['CREDIT_GUARD_REGION']).toBe(region);

    // Inspect every IAM policy statement cleanly
    const allStatements = policies.flatMap((p) => {
      const doc = p.Properties['PolicyDocument'] as {
        Statement: Array<{
          Effect: string;
          Action: string | string[];
          Resource: unknown;
          Condition?: Record<string, unknown>;
        }>;
      };
      return doc.Statement;
    });

    const allowActions = allStatements
      .filter((s) => s.Effect === 'Allow')
      .flatMap((s) => (Array.isArray(s.Action) ? s.Action : [s.Action]));
    const denyActions = allStatements
      .filter((s) => s.Effect === 'Deny')
      .flatMap((s) => (Array.isArray(s.Action) ? s.Action : [s.Action]));

    for (const action of READ_ONLY_INGESTION_EC2_ACTIONS) {
      expect(allowActions).toContain(action);
    }
    for (const action of READ_ONLY_INGESTION_STS_ACTIONS) {
      expect(allowActions).toContain(action);
    }
    for (const denied of EXPLICIT_DENY_MUTATING_ACTIONS) {
      expect(allowActions).not.toContain(denied);
      expect(denyActions).toContain(denied);
    }
    // Zero wildcard actions allowed in read-only ingestion role
    expect(allowActions.some((a) => a.includes('*'))).toBe(false);
    // Unused SCHEMA_VERSION_V1 reference sanity check
    expect(SCHEMA_VERSION_V1).toBe('1.0.0');
  });

  it('scopes a deployment to explicit test instances and rejects unrelated events before AWS reads', async () => {
    const allowedId = 'i-00000000000000001';
    const template = synthCreditGuardEc2IngestionTemplate({
      accountAlias, expectedAwsAccountId: awsAccountId, region,
      instanceIds: [allowedId], reserveConcurrency: false,
    }) as { Resources: Record<string, { Type: string; Properties: Record<string, unknown> }> };
    const resources = Object.values(template.Resources);
    const rule = resources.find(r => r.Type === 'AWS::Events::Rule')!;
    const fn = resources.find(r => r.Type === 'AWS::Lambda::Function')!;
    expect(rule.Properties.EventPattern).toMatchObject({ detail: { 'instance-id': [allowedId] } });
    expect(fn.Properties.ReservedConcurrentExecutions).toBeUndefined();
    expect(fn.Properties.Environment).toMatchObject({ Variables: {
      CREDIT_GUARD_ALLOWED_EC2_IDS: allowedId, CREDIT_GUARD_INCLUDE_SEEDED_COMPARISON: 'false',
    } });
    expect(() => synthCreditGuardEc2IngestionTemplate({
      accountAlias, expectedAwsAccountId: awsAccountId, region, instanceIds: [],
    })).toThrow(/instance ID/);

    const bundledPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)),
      '../../services/estimator/dist/lambda-ec2-ingestion/index.js');
    const bundled = createRequire(import.meta.url)(bundledPath);
    const sdk = makeFakeScopedEc2Client({});
    const handler = bundled.createEc2IngestionLambdaHandler({
      env: { CREDIT_GUARD_ACCOUNT_ALIAS: accountAlias, CREDIT_GUARD_EXPECTED_ACCOUNT_ID: awsAccountId,
        CREDIT_GUARD_REGION: region, CREDIT_GUARD_ALLOWED_EC2_IDS: allowedId },
      nowUtc: () => '2026-12-18T18:05:02Z',
      ec2SdkClient: sdk.sdkClient,
      stsClientFactory: sdk.stsFactory,
    });
    await expect(handler({ detail: { 'instance-id': 'i-00000000000000002' } }))
      .rejects.toThrow(/outside the configured test scope/);
  });

  it('requires sourced regional rates for the live pilot and refuses fixture pricing before AWS reads', async () => {
    const scopedFixture = {
      ...EC2_PRICE_CATALOG_V1,
      rates: EC2_PRICE_CATALOG_V1.rates.filter(rate => rate.region === region),
    };
    const scopedLive = {
      ...scopedFixture,
      rates: scopedFixture.rates.map(rate => ({ ...rate, source: 'aws-price-list-api' })),
    };
    const allowedId = 'i-00000000000000001';
    expect(() => synthCreditGuardEc2IngestionTemplate({
      accountAlias, expectedAwsAccountId: awsAccountId, region, instanceIds: [allowedId],
      livePriceCatalog: scopedFixture,
    })).toThrow(/AWS Price List/);
    const template = synthCreditGuardEc2IngestionTemplate({
      accountAlias, expectedAwsAccountId: awsAccountId, region, instanceIds: [allowedId],
      reserveConcurrency: false, livePriceCatalog: scopedLive,
    }) as { Resources: Record<string, { Type: string; Properties: Record<string, unknown> }> };
    const fn = Object.values(template.Resources).find(resource => resource.Type === 'AWS::Lambda::Function')!;
    expect(fn.Properties.Environment).toMatchObject({ Variables: {
      CREDIT_GUARD_REQUIRE_LIVE_PRICING: 'true',
      CREDIT_GUARD_EC2_PRICE_CATALOG: JSON.stringify(scopedLive),
    } });
    const published = synthCreditGuardEc2IngestionTemplate({
      accountAlias, expectedAwsAccountId: awsAccountId, region, instanceIds: [allowedId],
      reserveConcurrency: false, livePriceCatalog: scopedLive,
      publishedAsset: { bucketName: 'credit-guard-fixture-assets', objectKey: 'bundle-hash.zip' },
    }) as { Resources: Record<string, { Type: string; Properties: Record<string, unknown> }>; Parameters?: Record<string, unknown> };
    expect(published.Parameters?.BootstrapVersion).toBeUndefined();
    const publishedFn = Object.values(published.Resources).find(resource => resource.Type === 'AWS::Lambda::Function')!;
    expect(publishedFn.Properties.Code).toMatchObject({ S3Bucket: 'credit-guard-fixture-assets', S3Key: 'bundle-hash.zip' });
    const externalRoleArn = `arn:aws:iam::${awsAccountId}:role/credit-guard-${accountAlias}-ingestion-role`;
    const scopedPilot = synthCreditGuardEc2IngestionTemplate({
      accountAlias, expectedAwsAccountId: awsAccountId, region, instanceIds: [allowedId],
      reserveConcurrency: false, livePriceCatalog: scopedLive,
      publishedAsset: { bucketName: 'credit-guard-fixture-assets', objectKey: 'bundle-hash.zip' },
      externalIngestionRoleArn: externalRoleArn,
    }) as { Resources: Record<string, { Type: string; Properties: Record<string, unknown> }> };
    expect(Object.values(scopedPilot.Resources)).toHaveLength(6);
    expect(Object.values(scopedPilot.Resources).some(resource => resource.Type.startsWith('AWS::IAM::'))).toBe(false);
    const scopedFn = Object.values(scopedPilot.Resources).find(resource => resource.Type === 'AWS::Lambda::Function')!;
    expect(scopedFn.Properties.Role).toBe(externalRoleArn);
    expect(scopedFn.Properties.FunctionName).toBe(`credit-guard-ec2-ingest-${accountAlias}`);
    expect(scopedFn.Properties.ReservedConcurrentExecutions).toBeUndefined();
    const bundledPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)),
      '../../services/estimator/dist/lambda-ec2-ingestion/index.js');
    const bundled = createRequire(import.meta.url)(bundledPath);
    const handler = bundled.createEc2IngestionLambdaHandler({
      env: { CREDIT_GUARD_ACCOUNT_ALIAS: accountAlias, CREDIT_GUARD_EXPECTED_ACCOUNT_ID: awsAccountId,
        CREDIT_GUARD_REGION: region, CREDIT_GUARD_ALLOWED_EC2_IDS: allowedId,
        CREDIT_GUARD_REQUIRE_LIVE_PRICING: 'true', CREDIT_GUARD_EC2_PRICE_CATALOG: JSON.stringify(scopedFixture) },
      nowUtc: () => '2026-12-18T18:05:02Z',
    });
    await expect(handler({ detail: { 'instance-id': allowedId } })).rejects.toThrow(/requires a scoped AWS Price List catalog/);
  });

  it('invokes the packaged CommonJS Lambda bundle locally with fake AWS clients and emits a redacted inventory and common view record (FR-03 / S01)', async () => {
    const requireFn = createRequire(import.meta.url);
    const bundledPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../services/estimator/dist/lambda-ec2-ingestion/index.js',
    );
    const bundledModule = requireFn(bundledPath) as {
      handler?: unknown;
      createEc2IngestionLambdaHandler?: (deps: {
        env: Record<string, string | undefined>;
        nowUtc: () => string;
        ec2SdkClient: EC2Client;
        stsClientFactory: () => { getCallerIdentity: () => Promise<{ Account: string }> };
        emitRecord: (record: Ec2IngestionEmittedRecord) => void;
      }) => (event: unknown) => Promise<{
        statusCode: number;
        record: Ec2IngestionEmittedRecord;
      }>;
    };

    expect(typeof bundledModule.handler).toBe('function');
    expect(typeof bundledModule.createEc2IngestionLambdaHandler).toBe('function');

    const fakeSdk = makeFakeScopedEc2Client({ includeSensitiveTag: true });
    const emitted: Ec2IngestionEmittedRecord[] = [];
    // Advancing clock: arrival at entry (18:00:08Z) -> post-Describe inventory (18:00:14Z) -> publish emit (18:00:17Z)
    const clockTicks = [
      '2026-12-18T18:00:08Z',
      '2026-12-18T18:00:14Z',
      '2026-12-18T18:00:17Z',
    ];
    let clockIdx = 0;
    const packagedHandler = bundledModule.createEc2IngestionLambdaHandler!({
      env: {
        CREDIT_GUARD_ACCOUNT_ALIAS: accountAlias,
        CREDIT_GUARD_EXPECTED_ACCOUNT_ID: awsAccountId,
        CREDIT_GUARD_REGION: region,
        CREDIT_GUARD_SYNTHETIC_MODE: 'false',
        CREDIT_GUARD_INCLUDE_SEEDED_COMPARISON: 'true',
      },
      nowUtc: () => clockTicks[Math.min(clockIdx++, clockTicks.length - 1)]!,
      ec2SdkClient: fakeSdk.sdkClient,
      stsClientFactory: fakeSdk.stsFactory,
      emitRecord: (rec) => {
        emitted.push(rec);
      },
    });

    const events = buildWinterFestEc2StateEvents();
    const response = await packagedHandler(events.rehearsalEvents[1]!);

    expect(response.statusCode).toBe(200);
    expect(emitted).toHaveLength(1);
    const record = emitted[0]!;
    expect(record.kind).toBe('credit-guard.ec2-ingestion.record.v1');
    expect(record.accountAlias).toBe(accountAlias);
    expect(record.region).toBe(region);
    expect(record.reportOrigin).toBe('mixed-real-and-synthetic');
    expect(record.redactionCheck).toEqual({ passed: true, rawIdentifiersFound: 0 });
    expect(record.ec2Inventory).toHaveLength(1);
    expect(record.ec2Inventory[0]!.totalHourlyRunningUsd.displayUsd).toBe('0.05');
    expect(record.ec2Inventory[0]!.coverageStatus).toBe('complete');

    // Verify all three timing fields and strict progression (event < arrival < inventory < emitted)
    const inv = record.ec2Inventory[0]!;
    expect(inv.firstEventAtUtc).toBe('2026-12-18T18:00:05.000Z');
    expect(inv.firstReceivedAtUtc).toBe('2026-12-18T18:00:08Z');
    expect(inv.inventoryRecordedAtUtc).toBe('2026-12-18T18:00:14Z');
    expect(record.emittedAtUtc).toBe('2026-12-18T18:00:17Z');
    expect(inv.timing.eventToArrivalSeconds).toBe(3);
    expect(inv.timing.arrivalToInventorySeconds).toBe(6);
    expect(inv.timing.totalProcessingSeconds).toBe(9);
    expect(Date.parse(inv.firstEventAtUtc)).toBeLessThan(Date.parse(inv.firstReceivedAtUtc));
    expect(Date.parse(inv.firstReceivedAtUtc)).toBeLessThan(Date.parse(inv.inventoryRecordedAtUtc));
    expect(Date.parse(inv.inventoryRecordedAtUtc)).toBeLessThan(Date.parse(record.emittedAtUtc));

    expect(record.boardSummary.totalObservedHourlyBurnUsd.displayUsd).toBe('0.05');
    expect(record.boardSummary.replayComparisonCount).toBe(1);
    expect(fakeSdk.commandsSent.length).toBeGreaterThan(0);

    const serializedRecord = JSON.stringify(record);
    expect(serializedRecord).not.toContain(awsAccountId);
    expect(serializedRecord).not.toContain(REHEARSAL_EC2_RAW_ID);
    expect(serializedRecord).not.toContain('arn:aws:');

    // Terminal 'terminated' notification when Describe can no longer find the instance -> safe redacted record (no retry failure!)
    const absentTerminalSdk = makeFakeScopedEc2Client({ emptyDescribeReservations: true });
    const terminalEmitted: Ec2IngestionEmittedRecord[] = [];
    const terminalTicks = [
      '2026-12-18T18:05:02Z',
      '2026-12-18T18:05:05Z',
      '2026-12-18T18:05:06Z',
    ];
    let termIdx = 0;
    const terminalHandler = bundledModule.createEc2IngestionLambdaHandler!({
      env: {
        CREDIT_GUARD_ACCOUNT_ALIAS: accountAlias,
        CREDIT_GUARD_EXPECTED_ACCOUNT_ID: awsAccountId,
        CREDIT_GUARD_REGION: region,
        CREDIT_GUARD_SYNTHETIC_MODE: 'false',
        CREDIT_GUARD_INCLUDE_SEEDED_COMPARISON: 'true',
      },
      nowUtc: () => terminalTicks[Math.min(termIdx++, terminalTicks.length - 1)]!,
      ec2SdkClient: absentTerminalSdk.sdkClient,
      stsClientFactory: absentTerminalSdk.stsFactory,
      emitRecord: (rec) => {
        terminalEmitted.push(rec);
      },
    });
    const terminatedEvent = {
      ...events.rehearsalEvents[1]!,
      id: 'eb-s01-rehearsal-terminated-1',
      time: '2026-12-18T18:05:00Z',
      detail: {
        ...events.rehearsalEvents[1]!.detail,
        state: 'terminated' as const,
      },
    };
    const terminalResp = await terminalHandler(terminatedEvent);
    expect(terminalResp.statusCode).toBe(200);
    expect(terminalEmitted).toHaveLength(1);
    const termRec = terminalEmitted[0]!;
    expect(termRec.ec2Inventory[0]!.currentState).toBe('terminated');
    expect(termRec.ec2Inventory[0]!.coverageStatus).toBe('unknown');
    expect(termRec.ec2Inventory[0]!.instanceSpecs.instanceType).toBe('unknown-instance-type');
    expect(termRec.ec2Inventory[0]!.instanceSpecs.rootDeviceType).toBe('unknown');
    expect(termRec.ec2Inventory[0]!.instanceSpecs.ebsDetailsComplete).toBe(false);
    expect(termRec.ec2Inventory[0]!.instanceSpecs.stopProtectionKnown).toBe(false);
    expect(termRec.ec2Inventory[0]!.instanceSpecs.specsWarnings?.join(' ')).toContain('Known:');
    expect(termRec.ec2Inventory[0]!.instanceSpecs.specsWarnings?.join(' ')).toContain('Unknown:');
    expect(termRec.ec2Inventory[0]!.timing.arrivalToInventorySeconds).toBe(3);
    expect(termRec.redactionCheck).toEqual({ passed: true, rawIdentifiersFound: 0 });
    const termEntry = termRec.incidentEntries.find((i) => i.service === 'aws-ec2')!;
    expect(termEntry.status).toBe('insufficient-evidence');
    expect(termEntry.pendingDecision.action).toBeNull();
    expect(JSON.stringify(termRec)).not.toContain(awsAccountId);
    expect(JSON.stringify(termRec)).not.toContain(REHEARSAL_EC2_RAW_ID);

    // Non-terminal 'running' instance missing during Describe -> recoverable error reserved for retry
    const absentRunningSdk = makeFakeScopedEc2Client({ emptyDescribeReservations: true });
    let runTick = 0;
    const runningMissHandler = bundledModule.createEc2IngestionLambdaHandler!({
      env: {
        CREDIT_GUARD_ACCOUNT_ALIAS: accountAlias,
        CREDIT_GUARD_EXPECTED_ACCOUNT_ID: awsAccountId,
        CREDIT_GUARD_REGION: region,
      },
      nowUtc: () => ['2026-12-18T18:00:08Z', '2026-12-18T18:00:10Z'][Math.min(runTick++, 1)]!,
      ec2SdkClient: absentRunningSdk.sdkClient,
      stsClientFactory: absentRunningSdk.stsFactory,
      emitRecord: () => undefined,
    });
    await expect(runningMissHandler(events.rehearsalEvents[1]!)).rejects.toMatchObject({
      name: 'RecoverableEc2DescribeError',
      retryable: true,
    });

    // Actual AWS SDK v3 InvalidInstanceID.NotFound exception paths (name and Code variants)
    for (const sdkNotFoundErr of [
      Object.assign(new Error("The instance ID 'i-0a1b2c3d4e5f60001' does not exist"), {
        name: 'InvalidInstanceID.NotFound',
      }),
      Object.assign(new Error('Invalid instance ID'), {
        name: 'EC2ServiceException',
        Code: 'InvalidInstanceID.NotFound',
      }),
    ]) {
      const sdkNotFoundTermClient = makeFakeScopedEc2Client({
        describeInstancesError: sdkNotFoundErr,
      });
      const sdkTermEmitted: Ec2IngestionEmittedRecord[] = [];
      let sdkTermIdx = 0;
      const sdkTermHandler = bundledModule.createEc2IngestionLambdaHandler!({
        env: {
          CREDIT_GUARD_ACCOUNT_ALIAS: accountAlias,
          CREDIT_GUARD_EXPECTED_ACCOUNT_ID: awsAccountId,
          CREDIT_GUARD_REGION: region,
        },
        nowUtc: () =>
          ['2026-12-18T18:05:02Z', '2026-12-18T18:05:04Z', '2026-12-18T18:05:05Z'][
            Math.min(sdkTermIdx++, 2)
          ]!,
        ec2SdkClient: sdkNotFoundTermClient.sdkClient,
        stsClientFactory: sdkNotFoundTermClient.stsFactory,
        emitRecord: (rec) => {
          sdkTermEmitted.push(rec);
        },
      });
      const sdkTermResp = await sdkTermHandler(terminatedEvent);
      expect(sdkTermResp.statusCode).toBe(200);
      expect(sdkTermEmitted).toHaveLength(1);
      expect(sdkTermEmitted[0]!.ec2Inventory[0]!.currentState).toBe('terminated');
      expect(sdkTermEmitted[0]!.ec2Inventory[0]!.coverageStatus).toBe('unknown');
      expect(sdkTermEmitted[0]!.incidentEntries.find((i) => i.service === 'aws-ec2')?.pendingDecision.action).toBeNull();
      expect(sdkTermEmitted[0]!.redactionCheck).toEqual({ passed: true, rawIdentifiersFound: 0 });

      const sdkNotFoundRunClient = makeFakeScopedEc2Client({
        describeInstancesError: sdkNotFoundErr,
      });
      let sdkRunIdx = 0;
      const sdkRunHandler = bundledModule.createEc2IngestionLambdaHandler!({
        env: {
          CREDIT_GUARD_ACCOUNT_ALIAS: accountAlias,
          CREDIT_GUARD_EXPECTED_ACCOUNT_ID: awsAccountId,
          CREDIT_GUARD_REGION: region,
        },
        nowUtc: () =>
          ['2026-12-18T18:00:08Z', '2026-12-18T18:00:10Z'][Math.min(sdkRunIdx++, 1)]!,
        ec2SdkClient: sdkNotFoundRunClient.sdkClient,
        stsClientFactory: sdkNotFoundRunClient.stsFactory,
        emitRecord: () => undefined,
      });
      await expect(sdkRunHandler(events.rehearsalEvents[1]!)).rejects.toMatchObject({
        name: 'RecoverableEc2DescribeError',
        retryable: true,
      });
    }

    // AccessDenied / UnauthorizedOperation MUST fail cleanly even on terminal events (never treated as absent!)
    const accessDeniedErr = Object.assign(
      new Error('User is not authorized to perform: ec2:DescribeInstances'),
      {
        name: 'UnauthorizedOperation',
        Code: 'AccessDenied',
      },
    );
    for (const ev of [terminatedEvent, events.rehearsalEvents[1]!]) {
      const deniedSdk = makeFakeScopedEc2Client({ describeInstancesError: accessDeniedErr });
      let deniedTick = 0;
      const deniedHandler = bundledModule.createEc2IngestionLambdaHandler!({
        env: {
          CREDIT_GUARD_ACCOUNT_ALIAS: accountAlias,
          CREDIT_GUARD_EXPECTED_ACCOUNT_ID: awsAccountId,
          CREDIT_GUARD_REGION: region,
        },
        nowUtc: () =>
          ['2026-12-18T18:05:02Z', '2026-12-18T18:05:04Z'][Math.min(deniedTick++, 1)]!,
        ec2SdkClient: deniedSdk.sdkClient,
        stsClientFactory: deniedSdk.stsFactory,
        emitRecord: () => undefined,
      });
      await expect(deniedHandler(ev)).rejects.toMatchObject({
        name: 'UnauthorizedOperation',
        Code: 'AccessDenied',
      });
    }

    // Packaged handler fails closed on missing account binding BEFORE calling EC2 Describe
    const unconfiguredFake = makeFakeScopedEc2Client();
    const badEnvHandler = bundledModule.createEc2IngestionLambdaHandler!({
      env: {
        CREDIT_GUARD_ACCOUNT_ALIAS: accountAlias,
        CREDIT_GUARD_REGION: region,
      },
      nowUtc: () => '2026-12-18T18:00:25Z',
      ec2SdkClient: unconfiguredFake.sdkClient,
      stsClientFactory: unconfiguredFake.stsFactory,
      emitRecord: () => undefined,
    });
    await expect(badEnvHandler(events.rehearsalEvents[1]!)).rejects.toThrow();
    expect(unconfiguredFake.commandsSent).toHaveLength(0);
  });

  it('preserves managed-group & protection tags across redaction, blocks proposals on missing stop protection or missing EBS details, and prices mixed EBS classes accurately (FR-03/A01, FR-04/FR-08)', async () => {
    const events = buildWinterFestEc2StateEvents();
    const resourceId = pseudonymizeEc2InstanceId(accountAlias, region, REHEARSAL_EC2_RAW_ID);
    const agedIntent = {
      schemaVersion: SCHEMA_VERSION_V1,
      intentRevision: 1,
      accountAlias,
      region,
      resourceId,
      service: 'aws-ec2' as const,
      protectionStatus: 'opted-in' as const,
      protectedWindows: [],
      plannedWorkWindows: [],
      optedInActions: ['stop-ec2-instance' as const],
      expectedState: 'stopped' as const,
      updatedBy: 'winter-fest-tech-lead',
      updatedAtUtc: '2026-12-18T15:00:00Z',
    };
    const idleActivity = {
      schemaVersion: SCHEMA_VERSION_V1,
      accountAlias,
      region,
      resourceId,
      observedAtUtc: '2026-12-18T22:15:30Z',
      window: { startUtc: '2026-12-18T22:00:00Z', endUtc: '2026-12-18T22:15:00Z' },
      maxAgeSeconds: 900,
      averageCpuPercent: 0.3,
      networkBytesPerHour: 512,
      sampleCount: 3,
      source: 'cloudwatch-ec2-metrics' as const,
    };

    const runDescribeScenario = async (
      opts: Parameters<typeof makeFakeScopedEc2Client>[0],
    ) => {
      const fake = makeFakeScopedEc2Client(opts);
      const adapter = createAwsSdkEc2DescribeClient({
        region,
        expectedAwsAccountId: awsAccountId,
        sdkClient: fake.sdkClient,
        stsClientFactory: fake.stsFactory,
      });
      const col = await collectEc2CreationEvents({
        events: [events.rehearsalEvents[1]!],
        accountAlias,
        region,
        expectedAwsAccountId: awsAccountId,
        instanceMappings: [],
        describeClient: adapter,
        allowUnmappedWithDescribe: true,
        defaultReceivedAtUtc: '2026-12-18T18:00:20Z',
        maxObservationAgeSeconds: 86_400,
        isSynthetic: false,
      });
      const assessment = evaluateEc2CreationIncident({
        observations: col.observations,
        additionalEvidence: col.evidence,
        intent: agedIntent,
        activitySnapshot: idleActivity,
        inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
        referenceUtc: '2026-12-18T22:16:00Z',
      });
      return { col, assessment };
    };

    // 1. Positive Describe response (50 GiB gp3, disableApiStop: false) -> eligible dry-run stop
    const positive = await runDescribeScenario({});
    expect(positive.assessment.inventoryItem.coverageStatus).toBe('complete');
    expect(positive.assessment.inventoryItem.instanceSpecs.ebsDetailsComplete).toBe(true);
    expect(positive.assessment.inventoryItem.instanceSpecs.stopProtectionKnown).toBe(true);
    expect(positive.assessment.status).toBe('awaiting-approval');

    // 2. Redacted managed-group tag containing raw AWS account & ARN -> managedByGroup stays true & ARN stripped!
    const redactedManaged = await runDescribeScenario({
      extraTags: [
        {
          Key: 'aws:autoscaling:groupName',
          Value: `arn:aws:autoscaling:${region}:${awsAccountId}:autoScalingGroup:abcd:autoScalingGroupName/worker-pool`,
        },
      ],
    });
    expect(redactedManaged.assessment.inventoryItem.instanceSpecs.managedByGroup).toBe(true);
    expect(JSON.stringify(redactedManaged.assessment)).not.toContain(awsAccountId);
    expect(JSON.stringify(redactedManaged.assessment)).not.toContain('arn:aws:');
    expect(redactedManaged.assessment.status).toBe('open');
    expect(redactedManaged.assessment.proposal).toBeNull();

    // 3. Redacted protection tag containing raw ARN -> stays protected-preserved!
    const redactedProtected = await runDescribeScenario({
      extraTags: [
        {
          Key: 'credit-guard:protected',
          Value: `arn:aws:iam::${awsAccountId}:role/production-owner`,
        },
      ],
    });
    expect(redactedProtected.assessment.inventoryItem.instanceSpecs.protectedTagDetected).toBe(true);
    expect(redactedProtected.assessment.inventoryItem.instanceSpecs.tags?.['credit-guard:protected']).toBe(
      '[REDACTED_PRESENT]',
    );
    expect(JSON.stringify(redactedProtected.assessment)).not.toContain(awsAccountId);
    expect(redactedProtected.assessment.status).toBe('protected-preserved');
    expect(redactedProtected.assessment.proposal).toBeNull();

    // 4. Missing DisableApiStop Value -> NEVER infer disabled! Marked unknown & blocked from proposal
    const missingStopAttr = await runDescribeScenario({
      disableApiStopValue: 'omit',
    });
    expect(missingStopAttr.assessment.inventoryItem.instanceSpecs.stopProtectionKnown).toBe(false);
    expect(missingStopAttr.assessment.status).toBe('insufficient-evidence');
    expect(missingStopAttr.assessment.proposal).toBeNull();

    // 5. Mixed supported EBS volume types (50 GiB gp3 @ $0.08 + 100 GiB gp2 @ $0.10) -> priced per-volume accurately!
    // 50*0.08/730 + 100*0.10/730 = 14/730 = $0.019178082192/hr (displays $0.02 vs single-gp3 $0.016438)
    const mixedSupported = await runDescribeScenario({
      blockDeviceMappings: [
        { Ebs: { VolumeId: 'vol-0a1b2c3d4e5f00001' } },
        { Ebs: { VolumeId: 'vol-0a1b2c3d4e5f00002' } },
      ],
      volumes: [
        { VolumeId: 'vol-0a1b2c3d4e5f00001', Size: 50, VolumeType: 'gp3' },
        { VolumeId: 'vol-0a1b2c3d4e5f00002', Size: 100, VolumeType: 'gp2' },
      ],
    });
    expect(mixedSupported.assessment.inventoryItem.coverageStatus).toBe('complete');
    expect(mixedSupported.assessment.inventoryItem.residualStorageHourlyUsd.displayUsd).toBe('0.02');
    expect(mixedSupported.assessment.inventoryItem.residualStorageHourlyUsd.exactUsd).toBe(
      '0.019178082192',
    );

    // 6. Mixed with unsupported EBS class (io1) -> partial coverage & proposal blocked!
    const mixedUnsupported = await runDescribeScenario({
      blockDeviceMappings: [
        { Ebs: { VolumeId: 'vol-0a1b2c3d4e5f00001' } },
        { Ebs: { VolumeId: 'vol-0a1b2c3d4e5f00003' } },
      ],
      volumes: [
        { VolumeId: 'vol-0a1b2c3d4e5f00001', Size: 50, VolumeType: 'gp3' },
        { VolumeId: 'vol-0a1b2c3d4e5f00003', Size: 100, VolumeType: 'io1' },
      ],
    });
    expect(mixedUnsupported.assessment.inventoryItem.coverageStatus).toBe('partial');
    expect(mixedUnsupported.assessment.inventoryItem.missingPrices).toContain(
      `${region}:aws-ec2:ebs-storage:io1`,
    );
    expect(mixedUnsupported.assessment.status).toBe('insufficient-evidence');
    expect(mixedUnsupported.assessment.proposal).toBeNull();

    // 7. Missing EBS details on EBS root instance -> 0 GiB (NO 1 GiB invented!), partial coverage, proposal blocked
    const missingEbsDetails = await runDescribeScenario({
      rootDeviceType: 'ebs',
      blockDeviceMappings: [],
      volumes: [],
    });
    expect(missingEbsDetails.assessment.inventoryItem.instanceSpecs.attachedEbsGb).toBe(0);
    expect(missingEbsDetails.assessment.inventoryItem.instanceSpecs.ebsDetailsComplete).toBe(false);
    expect(missingEbsDetails.assessment.inventoryItem.coverageStatus).toBe('partial');
    expect(missingEbsDetails.assessment.inventoryItem.missingPrices).toContain(
      `${region}:aws-ec2:ebs-storage:missing-details`,
    );
    expect(missingEbsDetails.assessment.status).toBe('insufficient-evidence');
    expect(missingEbsDetails.assessment.proposal).toBeNull();
  });
});
