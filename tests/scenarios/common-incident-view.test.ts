import { describe, expect, it } from 'vitest';
import {
  CommonIncidentBoardSchema,
  CommonIncidentEntrySchema,
  ContractValidationError,
  SCHEMA_VERSION_V1,
  parseWithBoundary,
} from '@credit-guard/contracts';
import {
  LIVESTREAM_EC2_RESOURCE_ID,
  REHEARSAL_EC2_RESOURCE_ID,
  WINTER_FEST_REHEARSAL_TARGET,
  buildLambdaConfigFixture,
  buildPaginatedSpikeGetMetricDataPages,
  buildWinterFestEc2FixtureMappings,
  buildWinterFestEc2StateEvents,
  collectEc2CreationEvents,
  createFixtureLambdaConfigClient,
  createPaginatedFixtureCloudWatchClient,
} from '@credit-guard/collectors';
import {
  EC2_PRICE_CATALOG_V1,
  REHEARSAL_LAMBDA_ID,
  WINTER_FEST_ACCOUNT,
  WINTER_FEST_REGION,
  buildCommonIncidentBoard,
  buildFreeFundingDepletionEarlier,
  buildPaidFundingZeroCredit,
  buildRehearsalWorkloadIntent,
  evaluateEc2CreationIncident,
  evaluateReadOnlyLambdaIncident,
  formatCommonIncidentBoardMarkdown,
  runDec17MilestoneCommonView,
  runLocalReplay,
  toCommonIncidentFromEc2,
  toCommonIncidentFromLambda,
  toCommonIncidentFromSeededReplay,
} from '@credit-guard/estimator';

describe('Common Incident View aggregation, scope isolation, contracts, and funding alignment (H-05)', () => {
  const refUtc = '2026-12-18T22:16:00Z';

  it('unifies EC2 S01 creation and Lambda S02 incidents with normalized horizons, complete evidence, per-resource residual, and combined EC2+Lambda funding forecasts', async () => {
    const view = await runDec17MilestoneCommonView();

    expect(view.freeBoard.accountMode).toBe('free');
    expect(view.paidBoard.accountMode).toBe('paid');
    expect(view.freeBoard.isSynthetic).toBe(true);
    expect(view.freeBoard.summary.totalIncidents).toBe(4);
    expect(view.freeBoard.summary.awaitingApprovalCount).toBe(3);
    expect(view.freeBoard.summary.protectedPreservedCount).toBe(1);
    expect(view.freeBoard.ec2Inventory).toHaveLength(2);

    // Every item.evidenceIds resolves in board.evidence (including seededEntry)
    const freeEvidenceIds = new Set(view.freeBoard.evidence.map((e) => e.evidenceId));
    for (const item of view.freeBoard.items) {
      for (const evId of item.evidenceIds) {
        expect(freeEvidenceIds.has(evId)).toBe(true);
      }
    }

    // Rehearsal EC2 + Protected EC2 + CloudWatch Lambda (no seeded double counting)
    // = $0.052079452055 + $0.111958904110 + $30.12006 = $30.284098356165 -> $30.28/hr
    expect(view.freeBoard.summary.totalObservedHourlyBurnUsd.displayUsd).toBe('30.28');
    // Normalized to 12.00h: Lambda 12h ($359.994...) + EC2 prorated 12h ($0.4992) = $360.493... -> $360.49
    expect(view.freeBoard.summary.avoidableSpendHorizonHours).toBe('12.00');
    expect(view.freeBoard.summary.totalModeledAvoidableSpendUsd.displayUsd).toBe('360.49');

    // Lambda per-resource residual stays $0.12/hr (not polluted by EC2 burn)
    const cwLambdaItem = view.freeBoard.items.find(
      (i) => i.service === 'aws-lambda' && i.signalSource === 'cloudwatch-sweep',
    );
    expect(cwLambdaItem?.costImpact.residualHourlyCostUsd.displayUsd).toBe('0.12');

    // Both Free and Paid funding forecasts include EC2 S01 burn ($30.28/hr total burn)
    expect(view.freeBoard.fundingForecast?.estimatedHourlyBurnUsd.displayUsd).toBe('30.28');
    expect(view.freeBoard.fundingForecast?.freeRunway?.effectiveRunwayEndUtc).toBe(
      '2026-12-19T01:34:07.427Z',
    );
    expect(view.paidBoard.fundingForecast?.estimatedHourlyBurnUsd.displayUsd).toBe('30.28');
    expect(
      view.paidBoard.fundingForecast?.paidExposure?.projectedNetCashExposureUsd.displayUsd,
    ).toBe('2232.99');

    const md = formatCommonIncidentBoardMarkdown(view);
    expect(md).toContain(REHEARSAL_EC2_RESOURCE_ID);
    expect(md).toContain(LIVESTREAM_EC2_RESOURCE_ID);
    expect(md).toContain('360.49');
    expect(md).toContain('2232.99');
  });

  it('isolates summaryByResource by full scope, supports reversed replay/live order, fractional horizonHours, and preserves non-12h Lambda horizon', async () => {
    const postWindow = { startUtc: '2026-12-18T22:00:00Z', endUtc: '2026-12-18T22:15:00Z' } as const;
    const postPages = buildPaginatedSpikeGetMetricDataPages({
      baseHourUtc: postWindow.startUtc,
    });

    // Protected workload with 6h proposalHorizonHours (no proposal generated)
    const protectedLambdaIntent = buildRehearsalWorkloadIntent({
      referenceUtc: refUtc,
      protectionStatus: 'protected',
      resourceId: REHEARSAL_LAMBDA_ID,
    });
    const non12hLambda = await evaluateReadOnlyLambdaIncident({
      cloudWatchClient: createPaginatedFixtureCloudWatchClient(postPages),
      lambdaConfigClient: createFixtureLambdaConfigClient(buildLambdaConfigFixture()),
      functionName: WINTER_FEST_REHEARSAL_TARGET.functionName,
      intent: protectedLambdaIntent,
      funding: buildFreeFundingDepletionEarlier(refUtc),
      queryWindow: postWindow,
      collectedAtUtc: refUtc,
      forecastHorizon: { startUtc: refUtc, endUtc: '2026-12-19T10:16:00Z' },
      proposalHorizonHours: 6,
    });
    const non12hEntry = toCommonIncidentFromLambda(non12hLambda);
    expect(non12hEntry.costImpact.horizonHours).toBe('6');

    // Fractional horizonHours in toCommonIncidentFromEc2 must NOT throw BigInt(1.5)
    const ec2Events = buildWinterFestEc2StateEvents();
    const ec2Mappings = buildWinterFestEc2FixtureMappings();
    const ec2UsEast = await collectEc2CreationEvents({
      events: ec2Events.rehearsalEvents,
      accountAlias: WINTER_FEST_ACCOUNT,
      region: 'us-east-1',
      instanceMappings: ec2Mappings,
      receivedAtByEventId: ec2Events.receivedAtByEventId,
      defaultReceivedAtUtc: '2026-12-18T18:00:20Z',
    });
    const ec2West = await collectEc2CreationEvents({
      events: ec2Events.rehearsalEvents.map((e) => ({
        ...e,
        id: `${e.id}-west`,
        region: 'us-west-2',
        resources: [`arn:aws:ec2:us-west-2:111122223333:instance/${e.detail['instance-id']}`],
      })),
      accountAlias: WINTER_FEST_ACCOUNT,
      region: 'us-west-2',
      instanceMappings: ec2Mappings,
      receivedAtByEventId: {
        'eb-s01-rehearsal-launch-1-west': '2026-12-18T18:00:02Z',
        'eb-s01-rehearsal-running-1-west': '2026-12-18T18:00:07Z',
      },
      defaultReceivedAtUtc: '2026-12-18T18:00:20Z',
    });

    const eastAssessment = evaluateEc2CreationIncident({
      observations: ec2UsEast.observations,
      additionalEvidence: ec2UsEast.evidence,
      inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
      referenceUtc: refUtc,
      intent: {
        schemaVersion: SCHEMA_VERSION_V1,
        intentRevision: 1,
        accountAlias: WINTER_FEST_ACCOUNT,
        region: 'us-east-1',
        resourceId: REHEARSAL_EC2_RESOURCE_ID,
        service: 'aws-ec2',
        protectionStatus: 'opted-in',
        protectedWindows: [],
        plannedWorkWindows: [],
        optedInActions: ['stop-ec2-instance'],
        expectedState: 'stopped',
        updatedBy: 'lead',
        updatedAtUtc: '2026-12-18T15:00:00Z',
      },
    });
    const westCatalog = {
      ...EC2_PRICE_CATALOG_V1,
      rates: [
        ...EC2_PRICE_CATALOG_V1.rates,
        ...EC2_PRICE_CATALOG_V1.rates.map((r) => ({
          ...r,
          rateId: `${r.rateId}-west`,
          region: 'us-west-2',
        })),
      ],
    };
    const westAssessment = evaluateEc2CreationIncident({
      observations: ec2West.observations,
      additionalEvidence: ec2West.evidence,
      catalog: westCatalog,
      inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
      referenceUtc: refUtc,
      intent: {
        schemaVersion: SCHEMA_VERSION_V1,
        intentRevision: 1,
        accountAlias: WINTER_FEST_ACCOUNT,
        region: 'us-west-2',
        resourceId: REHEARSAL_EC2_RESOURCE_ID,
        service: 'aws-ec2',
        protectionStatus: 'opted-in',
        protectedWindows: [],
        plannedWorkWindows: [],
        optedInActions: ['stop-ec2-instance'],
        expectedState: 'stopped',
        updatedBy: 'lead',
        updatedAtUtc: '2026-12-18T15:00:00Z',
      },
    });

    const fractionalEc2Entry = toCommonIncidentFromEc2(eastAssessment, '1.5');
    expect(fractionalEc2Entry.costImpact.horizonHours).toBe('18.00');
    // Verify projectedGross fallback when proposal is null works with fractional horizonHours
    const noPropWest = { ...westAssessment, proposal: null, status: 'open' as const };
    const fracNoProp = toCommonIncidentFromEc2(noPropWest, '1.5');
    expect(fracNoProp.costImpact.projectedHorizonGrossUsd.displayUsd).toBe('0.08');

    // Cross-region resources sharing the same resourceId MUST NOT collapse in summaryByResource!
    const multiRegionBoard = buildCommonIncidentBoard({
      accountAlias: WINTER_FEST_ACCOUNT,
      accountMode: 'free',
      generatedAtUtc: refUtc,
      isSynthetic: false, // board MUST propagate isSynthetic=true from child synthetic assessments
      ec2Assessments: [eastAssessment, westAssessment],
      lambdaAssessments: [],
      fundingForecast: null,
    });
    expect(multiRegionBoard.isSynthetic).toBe(true);
    expect(multiRegionBoard.summary.totalObservedHourlyBurnUsd.displayUsd).toBe('0.10'); // 2 * ~0.052

    // Reversed synthetic-replay + cloudwatch-sweep order must still prefer cloudwatch-sweep & produce identical burn
    const lambdaLive = await evaluateReadOnlyLambdaIncident({
      cloudWatchClient: createPaginatedFixtureCloudWatchClient(postPages),
      lambdaConfigClient: createFixtureLambdaConfigClient(buildLambdaConfigFixture()),
      functionName: WINTER_FEST_REHEARSAL_TARGET.functionName,
      intent: buildRehearsalWorkloadIntent({
        referenceUtc: refUtc,
        protectionStatus: 'opted-in',
        resourceId: REHEARSAL_LAMBDA_ID,
      }),
      funding: buildPaidFundingZeroCredit(),
      queryWindow: postWindow,
      collectedAtUtc: refUtc,
      forecastHorizon: { startUtc: refUtc, endUtc: '2026-12-21T22:16:00Z' },
    });
    const replayReport = runLocalReplay();
    const seededEntry = toCommonIncidentFromSeededReplay(replayReport, refUtc);
    const liveEntry = toCommonIncidentFromLambda(lambdaLive);

    const reversedBoard = buildCommonIncidentBoard({
      accountAlias: WINTER_FEST_ACCOUNT,
      accountMode: 'paid',
      generatedAtUtc: refUtc,
      isSynthetic: true,
      ec2Assessments: [],
      lambdaAssessments: [],
      extraEntries: [seededEntry, liveEntry],
      extraEvidence: [...replayReport.run2PostRehearsal.evidence, ...lambdaLive.evidence],
      fundingForecast: lambdaLive.forecast,
    });
    expect(reversedBoard.summary.totalObservedHourlyBurnUsd.displayUsd).toBe('30.12');
    expect(reversedBoard.summary.totalModeledAvoidableSpendUsd.displayUsd).toBe('359.99');
  });

  it('rejects board/entry schema and scope mismatches cleanly', async () => {
    const view = await runDec17MilestoneCommonView();
    const seededOnly = view.freeBoard.items[0]!;

    // Invalid scenarioId/service combination
    expect(() =>
      parseWithBoundary('CommonIncidentEntry', CommonIncidentEntrySchema, {
        ...seededOnly,
        scenarioId: 'S02',
      }),
    ).toThrow(ContractValidationError);

    // Invalid pendingDecision action for service
    expect(() =>
      parseWithBoundary('CommonIncidentEntry', CommonIncidentEntrySchema, {
        ...seededOnly,
        pendingDecision: {
          ...seededOnly.pendingDecision,
          action: 'set-lambda-concurrency-cap',
        },
      }),
    ).toThrow(ContractValidationError);

    // Missing evidence reference in CommonIncidentBoard
    expect(() =>
      parseWithBoundary('CommonIncidentBoard', CommonIncidentBoardSchema, {
        ...view.freeBoard,
        evidence: [],
      }),
    ).toThrow(ContractValidationError);

    // Forged isSynthetic: false when synthetic entries are present
    expect(() =>
      parseWithBoundary('CommonIncidentBoard', CommonIncidentBoardSchema, {
        ...view.freeBoard,
        isSynthetic: false,
      }),
    ).toThrow(ContractValidationError);

    // Mismatched fundingForecast accountMode in buildCommonIncidentBoard
    expect(() =>
      buildCommonIncidentBoard({
        accountAlias: WINTER_FEST_ACCOUNT,
        accountMode: 'free',
        generatedAtUtc: refUtc,
        isSynthetic: true,
        ec2Assessments: [],
        lambdaAssessments: [],
        fundingForecast: view.paidBoard.fundingForecast,
      }),
    ).toThrow(ContractValidationError);

    expect(WINTER_FEST_REGION).toBe('us-east-1');
  });
});
