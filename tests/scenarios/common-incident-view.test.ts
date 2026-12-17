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
    expect(view.freeBoard.summary.totalIncidents).toBe(3);
    expect(view.freeBoard.summary.awaitingApprovalCount).toBe(2);
    expect(view.freeBoard.summary.protectedPreservedCount).toBe(1);
    expect(view.freeBoard.summary.replayComparisonCount).toBe(1);
    expect(view.freeBoard.ec2Inventory).toHaveLength(2);
    expect(view.freeBoard.evidence.some((e) => e.kind === 'ec2-activity')).toBe(true);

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
    expect(md).toContain('Seeded Replay Comparison (Non-Actionable Baseline)');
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
      maxObservationAgeSeconds: 86_400,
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
      maxObservationAgeSeconds: 86_400,
    });

    const eastAssessment = evaluateEc2CreationIncident({
      observations: ec2UsEast.observations,
      additionalEvidence: ec2UsEast.evidence,
      inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
      referenceUtc: refUtc,
      activitySnapshot: {
        schemaVersion: SCHEMA_VERSION_V1,
        accountAlias: WINTER_FEST_ACCOUNT,
        region: 'us-east-1',
        resourceId: REHEARSAL_EC2_RESOURCE_ID,
        observedAtUtc: '2026-12-18T22:15:30Z',
        window: { startUtc: '2026-12-18T22:00:00Z', endUtc: '2026-12-18T22:15:00Z' },
        maxAgeSeconds: 900,
        averageCpuPercent: 0.4,
        networkBytesPerHour: 1024,
        sampleCount: 3,
        source: 'cloudwatch-ec2-metrics',
      },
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
      activitySnapshot: {
        schemaVersion: SCHEMA_VERSION_V1,
        accountAlias: WINTER_FEST_ACCOUNT,
        region: 'us-west-2',
        resourceId: REHEARSAL_EC2_RESOURCE_ID,
        observedAtUtc: '2026-12-18T22:15:30Z',
        window: { startUtc: '2026-12-18T22:00:00Z', endUtc: '2026-12-18T22:15:00Z' },
        maxAgeSeconds: 900,
        averageCpuPercent: 0.4,
        networkBytesPerHour: 1024,
        sampleCount: 3,
        source: 'cloudwatch-ec2-metrics',
      },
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
    expect(reversedBoard.summary.totalIncidents).toBe(1);
    expect(reversedBoard.summary.replayComparisonCount).toBe(1);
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

  it('rejects cross-resource evidence ID reassignment, conflicting evidence reuse, unresolved ties, and excludes replay comparison from actionable counts (FR-10 / A06)', async () => {
    const view = await runDec17MilestoneCommonView();
    const ec2Item = view.freeBoard.items.find((i) => i.service === 'aws-ec2')!;
    const foreignEvidence = view.freeBoard.evidence.find(
      (e) => e.resourceId !== ec2Item.resourceId,
    )!;

    // 1. Schema must reject an item referencing an evidenceId owned by another resource
    expect(() =>
      parseWithBoundary('CommonIncidentBoard', CommonIncidentBoardSchema, {
        ...view.freeBoard,
        items: view.freeBoard.items.map((item) =>
          item.incidentId === ec2Item.incidentId
            ? { ...item, evidenceIds: [foreignEvidence.evidenceId] }
            : item,
        ),
      }),
    ).toThrow(ContractValidationError);

    // 2. buildCommonIncidentBoard must reject conflicting evidence ID reuse before Map overwrite
    expect(() =>
      buildCommonIncidentBoard({
        accountAlias: WINTER_FEST_ACCOUNT,
        accountMode: 'free',
        generatedAtUtc: refUtc,
        isSynthetic: true,
        ec2Assessments: [],
        lambdaAssessments: [],
        extraEntries: [],
        extraEvidence: [
          foreignEvidence,
          { ...foreignEvidence, summary: 'mutated conflicting payload under same ID' },
        ],
        fundingForecast: null,
      }),
    ).toThrow(ContractValidationError);

    // 3. Reversing two same-source rows with conflicting costs resolves newest revision cleanly and rejects unresolved ties
    const cwEntry = view.freeBoard.items.find(
      (i) => i.service === 'aws-lambda' && i.signalSource === 'cloudwatch-sweep',
    )!;
    const cwEvidence = view.freeBoard.evidence.filter((e) => cwEntry.evidenceIds.includes(e.evidenceId));
    const olderRow = {
      ...cwEntry,
      status: 'open' as const,
      pendingDecision: {
        ...cwEntry.pendingDecision,
        action: null,
        proposalId: null,
        proposalDigest: null,
        approvalClassification: 'simulated-non-actionable' as const,
      },
      timestamps: {
        ...cwEntry.timestamps,
        lastObservedUtc: '2026-12-18T22:10:00Z',
        recordedAtUtc: '2026-12-18T22:10:00Z',
      },
      costImpact: {
        ...cwEntry.costImpact,
        observedHourlyCostUsd: {
          currency: 'USD' as const,
          exactUsd: '0.05',
          displayUsd: '0.05',
          roundedCents: 5,
          roundingMode: 'HALF_UP' as const,
        },
        modeledAvoidableSpendUsd: null,
      },
    };
    const newerRow = {
      ...cwEntry,
      status: 'open' as const,
      pendingDecision: {
        ...cwEntry.pendingDecision,
        action: null,
        proposalId: null,
        proposalDigest: null,
        approvalClassification: 'simulated-non-actionable' as const,
      },
      timestamps: {
        ...cwEntry.timestamps,
        lastObservedUtc: '2026-12-18T22:16:00Z',
        recordedAtUtc: '2026-12-18T22:16:00Z',
      },
      costImpact: {
        ...cwEntry.costImpact,
        observedHourlyCostUsd: {
          currency: 'USD' as const,
          exactUsd: '0.11',
          displayUsd: '0.11',
          roundedCents: 11,
          roundingMode: 'HALF_UP' as const,
        },
        modeledAvoidableSpendUsd: null,
      },
    };

    const forwardRev = buildCommonIncidentBoard({
      accountAlias: WINTER_FEST_ACCOUNT,
      accountMode: 'free',
      generatedAtUtc: refUtc,
      isSynthetic: true,
      ec2Assessments: [],
      lambdaAssessments: [],
      extraEntries: [olderRow, newerRow],
      extraEvidence: cwEvidence,
      fundingForecast: null,
    });
    const reverseRev = buildCommonIncidentBoard({
      accountAlias: WINTER_FEST_ACCOUNT,
      accountMode: 'free',
      generatedAtUtc: refUtc,
      isSynthetic: true,
      ec2Assessments: [],
      lambdaAssessments: [],
      extraEntries: [newerRow, olderRow],
      extraEvidence: cwEvidence,
      fundingForecast: null,
    });
    expect(forwardRev.summary.totalObservedHourlyBurnUsd.displayUsd).toBe('0.11');
    expect(reverseRev.summary.totalObservedHourlyBurnUsd.displayUsd).toBe('0.11');

    // Tied same-source conflicting rows at equal timestamps -> MUST reject in both orders
    const tiedRowB = {
      ...olderRow,
      costImpact: newerRow.costImpact,
    };
    expect(() =>
      buildCommonIncidentBoard({
        accountAlias: WINTER_FEST_ACCOUNT,
        accountMode: 'free',
        generatedAtUtc: refUtc,
        isSynthetic: true,
        ec2Assessments: [],
        lambdaAssessments: [],
        extraEntries: [olderRow, tiedRowB],
        extraEvidence: cwEvidence,
        fundingForecast: null,
      }),
    ).toThrow(ContractValidationError);
    expect(() =>
      buildCommonIncidentBoard({
        accountAlias: WINTER_FEST_ACCOUNT,
        accountMode: 'free',
        generatedAtUtc: refUtc,
        isSynthetic: true,
        ec2Assessments: [],
        lambdaAssessments: [],
        extraEntries: [tiedRowB, olderRow],
        extraEvidence: cwEvidence,
        fundingForecast: null,
      }),
    ).toThrow(ContractValidationError);

    // 4. Distinct non-overlapping incident windows on the same resource stay separate in items,
    // while summaryByResource reflects the latest live burn rate cleanly in either order
    const window1Row = {
      ...olderRow,
      incidentId: 'inc-w1',
      dedupeKey: `${cwEntry.dedupeKey}:w1`,
      timestamps: {
        ...olderRow.timestamps,
        eventAtUtc: '2026-12-18T10:00:00Z',
        receivedAtUtc: '2026-12-18T11:00:00Z',
        recordedAtUtc: '2026-12-18T11:00:00Z',
        lastObservedUtc: '2026-12-18T11:00:00Z',
      },
    };
    const window2Row = {
      ...newerRow,
      incidentId: 'inc-w2',
      dedupeKey: `${cwEntry.dedupeKey}:w2`,
      timestamps: {
        ...newerRow.timestamps,
        eventAtUtc: '2026-12-18T22:00:00Z',
        receivedAtUtc: '2026-12-18T23:00:00Z',
        recordedAtUtc: '2026-12-18T23:00:00Z',
        lastObservedUtc: '2026-12-18T23:00:00Z',
      },
    };
    const distinctFwd = buildCommonIncidentBoard({
      accountAlias: WINTER_FEST_ACCOUNT,
      accountMode: 'free',
      generatedAtUtc: refUtc,
      isSynthetic: true,
      ec2Assessments: [],
      lambdaAssessments: [],
      extraEntries: [window1Row, window2Row],
      extraEvidence: cwEvidence,
      fundingForecast: null,
    });
    const distinctRev = buildCommonIncidentBoard({
      accountAlias: WINTER_FEST_ACCOUNT,
      accountMode: 'free',
      generatedAtUtc: refUtc,
      isSynthetic: true,
      ec2Assessments: [],
      lambdaAssessments: [],
      extraEntries: [window2Row, window1Row],
      extraEvidence: cwEvidence,
      fundingForecast: null,
    });
    expect(distinctFwd.summary.totalIncidents).toBe(2);
    expect(distinctFwd.items.map((i) => i.incidentId).sort()).toEqual(['inc-w1', 'inc-w2']);
    expect(distinctFwd.summary.totalObservedHourlyBurnUsd.displayUsd).toBe('0.11');
    expect(distinctRev.summary.totalIncidents).toBe(2);
    expect(distinctRev.summary.totalObservedHourlyBurnUsd.displayUsd).toBe('0.11');

    // 5. Seeded replay comparison stays visible in items, excluded from actionable counts/live queue
    const replayItems = view.freeBoard.items.filter((i) => i.signalSource === 'synthetic-replay');
    expect(replayItems).toHaveLength(1);
    expect(replayItems[0]?.status).not.toBe('awaiting-approval');
    expect(replayItems[0]?.pendingDecision.action).toBeNull();
    expect(view.freeBoard.summary.totalIncidents).toBe(3);
    expect(view.freeBoard.summary.awaitingApprovalCount).toBe(2);
    expect(view.freeBoard.summary.replayComparisonCount).toBe(1);
  });

  it('resolves/rejects overlapping same-resource distinct-ID windows identically across all 6 permutations, scopes revision to same incident, and uses event recency for independent burn (FR-10)', async () => {
    const view = await runDec17MilestoneCommonView();
    const cwEntry = view.freeBoard.items.find(
      (i) => i.service === 'aws-lambda' && i.signalSource === 'cloudwatch-sweep',
    )!;
    const cwEvidence = view.freeBoard.evidence.filter((e) => cwEntry.evidenceIds.includes(e.evidenceId));

    const makeWinRow = (
      id: string,
      startUtc: string,
      endUtc: string,
      usd: string,
      cents: number,
      revision: number,
      recordedAtUtc: string,
    ) => ({
      ...cwEntry,
      incidentId: id,
      dedupeKey: `${cwEntry.dedupeKey}:${id}`,
      revision,
      status: 'open' as const,
      pendingDecision: {
        ...cwEntry.pendingDecision,
        action: null,
        proposalId: null,
        proposalDigest: null,
        approvalClassification: 'simulated-non-actionable' as const,
      },
      timestamps: {
        ...cwEntry.timestamps,
        eventAtUtc: startUtc,
        receivedAtUtc: endUtc,
        recordedAtUtc,
        lastObservedUtc: endUtc,
      },
      costImpact: {
        ...cwEntry.costImpact,
        observedHourlyCostUsd: {
          currency: 'USD' as const,
          exactUsd: usd,
          displayUsd: usd,
          roundedCents: cents,
          roundingMode: 'HALF_UP' as const,
        },
        modeledAvoidableSpendUsd: null,
      },
    });

    // Codex exact scenario: distinct IDs/keys, windows v1 (18:00-18:10), v2 (18:20-18:30), v3 (18:05-18:25)
    const v1 = makeWinRow('inc-v1', '2026-12-18T18:00:00Z', '2026-12-18T18:10:00Z', '0.05', 5, 1, '2026-12-18T18:10:05Z');
    const v2 = makeWinRow('inc-v2', '2026-12-18T18:20:00Z', '2026-12-18T18:30:00Z', '0.11', 11, 2, '2026-12-18T18:30:05Z');
    const v3 = makeWinRow('inc-v3', '2026-12-18T18:05:00Z', '2026-12-18T18:25:00Z', '0.25', 25, 3, '2026-12-18T18:25:05Z');

    const perms = [
      [v1, v2, v3],
      [v1, v3, v2],
      [v2, v1, v3],
      [v2, v3, v1],
      [v3, v1, v2],
      [v3, v2, v1],
    ];
    for (const perm of perms) {
      expect(() =>
        buildCommonIncidentBoard({
          accountAlias: WINTER_FEST_ACCOUNT,
          accountMode: 'free',
          generatedAtUtc: refUtc,
          isSynthetic: true,
          ec2Assessments: [],
          lambdaAssessments: [],
          extraEntries: perm,
          extraEvidence: cwEvidence,
          fundingForecast: null,
        }),
      ).toThrow(ContractValidationError);
    }

    // Independent non-overlapping windows preserve both AND use event recency (NOT revision/recordedAtUtc!) for current burn
    const earlierHighRev = makeWinRow(
      'inc-early',
      '2026-12-18T18:00:00Z',
      '2026-12-18T18:10:00Z',
      '0.05',
      5,
      9,
      '2026-12-18T23:59:00Z',
    );
    const laterLowRev = makeWinRow(
      'inc-late',
      '2026-12-18T18:20:00Z',
      '2026-12-18T18:30:00Z',
      '0.11',
      11,
      1,
      '2026-12-18T18:30:05Z',
    );
    for (const pair of [
      [earlierHighRev, laterLowRev],
      [laterLowRev, earlierHighRev],
    ]) {
      const board = buildCommonIncidentBoard({
        accountAlias: WINTER_FEST_ACCOUNT,
        accountMode: 'free',
        generatedAtUtc: refUtc,
        isSynthetic: true,
        ec2Assessments: [],
        lambdaAssessments: [],
        extraEntries: pair,
        extraEvidence: cwEvidence,
        fundingForecast: null,
      });
      expect(board.summary.totalIncidents).toBe(2);
      expect(board.items.map((i) => i.incidentId).sort()).toEqual(['inc-early', 'inc-late']);
      expect(board.summary.totalObservedHourlyBurnUsd.displayUsd).toBe('0.11');
    }
  });

  it('excludes "Live Incidents" from synthetic fixture reports, labels synthetic rows and simulated approvals, and prevents synthetic CloudWatch/EC2 rows from replacing real observations in mixed boards (FR-24)', async () => {
    const view = await runDec17MilestoneCommonView();
    expect(view.freeBoard.reportOrigin).toBe('synthetic-fixture');
    expect(view.freeBoard.summary.realIncidentCount).toBe(0);
    expect(view.freeBoard.summary.syntheticIncidentCount).toBe(3);
    expect(view.freeBoard.summary.simulatedApprovalCount).toBe(2);
    for (const item of view.freeBoard.items) {
      expect(item.dataOrigin).toBe('synthetic');
      if (item.status === 'awaiting-approval') {
        expect(item.pendingDecision.approvalClassification).toBe('simulated-approval');
        expect(item.pendingDecision.decisionReason).toContain('[SIMULATED DRY-RUN APPROVAL]');
      } else {
        expect(item.pendingDecision.approvalClassification).toBe('simulated-non-actionable');
      }
    }

    const md = formatCommonIncidentBoardMarkdown(view);
    expect(md).not.toMatch(/live incidents/i);
    expect(md).toContain('Synthetic Fixture Incidents (Simulated)');
    expect(md).toContain('[SYNTHETIC]');
    expect(md).toContain('simulated-approval:');
    expect(md).toContain('[SYNTHETIC SIMULATION FORECAST]');
    expect(md).toContain('Forecast Provenance: synthetic');

    // Schema must reject forged origin/approval labels on JSON entries
    expect(() =>
      parseWithBoundary('CommonIncidentEntry', CommonIncidentEntrySchema, {
        ...view.freeBoard.items[0]!,
        dataOrigin: 'real',
      }),
    ).toThrow(ContractValidationError);
    expect(() =>
      parseWithBoundary('CommonIncidentEntry', CommonIncidentEntrySchema, {
        ...view.freeBoard.items[0]!,
        pendingDecision: {
          ...view.freeBoard.items[0]!.pendingDecision,
          approvalClassification: 'live-approval',
        },
      }),
    ).toThrow(ContractValidationError);

    const ec2Synth = view.freeBoard.items.find(
      (i) => i.service === 'aws-ec2' && i.status === 'awaiting-approval',
    )!;
    const ec2Real = {
      ...ec2Synth,
      incidentId: 'inc-ec2-real-1',
      dedupeKey: `${ec2Synth.dedupeKey}:real`,
      isSynthetic: false,
      dataOrigin: 'real' as const,
      status: 'below-threshold' as const,
      pendingDecision: {
        ...ec2Synth.pendingDecision,
        action: null,
        proposalId: null,
        proposalDigest: null,
        approvalClassification: 'live-non-actionable' as const,
        decisionReason: 'Real EC2 observation within expected threshold.',
      },
      timestamps: {
        ...ec2Synth.timestamps,
        eventAtUtc: '2026-12-18T17:00:00Z',
        lastObservedUtc: '2026-12-18T17:10:00Z',
        recordedAtUtc: '2026-12-18T17:10:00Z',
      },
      costImpact: {
        ...ec2Synth.costImpact,
        observedHourlyCostUsd: {
          currency: 'USD' as const,
          exactUsd: '0.02',
          displayUsd: '0.02',
          roundedCents: 2,
          roundingMode: 'HALF_UP' as const,
        },
        modeledAvoidableSpendUsd: null,
      },
      timeline: ec2Synth.timeline.map((step) => ({ ...step, isSynthetic: false })),
    };

    const cwSynth = view.freeBoard.items.find(
      (i) => i.service === 'aws-lambda' && i.signalSource === 'cloudwatch-sweep',
    )!;
    const cwReal = {
      ...cwSynth,
      incidentId: 'inc-cw-real-1',
      dedupeKey: `${cwSynth.dedupeKey}:real`,
      isSynthetic: false,
      dataOrigin: 'real' as const,
      status: 'below-threshold' as const,
      pendingDecision: {
        ...cwSynth.pendingDecision,
        action: null,
        proposalId: null,
        proposalDigest: null,
        approvalClassification: 'live-non-actionable' as const,
        decisionReason: 'Real CloudWatch sweep below threshold.',
      },
      timestamps: {
        ...cwSynth.timestamps,
        eventAtUtc: '2026-12-18T17:00:00Z',
        lastObservedUtc: '2026-12-18T17:10:00Z',
        recordedAtUtc: '2026-12-18T17:10:00Z',
      },
      costImpact: {
        ...cwSynth.costImpact,
        observedHourlyCostUsd: {
          currency: 'USD' as const,
          exactUsd: '0.05',
          displayUsd: '0.05',
          roundedCents: 5,
          roundingMode: 'HALF_UP' as const,
        },
        modeledAvoidableSpendUsd: null,
      },
      timeline: cwSynth.timeline.map((step) => ({ ...step, isSynthetic: false })),
    };
    const cwRealSameWindow = {
      ...cwReal,
      incidentId: 'inc-cw-real-overlap',
      dedupeKey: `${cwSynth.dedupeKey}:real-overlap`,
      timestamps: cwSynth.timestamps,
    };

    const allEvidence = view.freeBoard.evidence;
    for (const [entries, expectedBurn] of [
      [[cwReal, cwSynth], '0.05'],
      [[cwSynth, cwReal], '0.05'],
      [[cwRealSameWindow, cwSynth], '0.05'],
      [[cwSynth, cwRealSameWindow], '0.05'],
      [[ec2Real, ec2Synth], '0.02'],
      [[ec2Synth, ec2Real], '0.02'],
    ] as const) {
      const mixedBoard = buildCommonIncidentBoard({
        accountAlias: WINTER_FEST_ACCOUNT,
        accountMode: 'free',
        generatedAtUtc: refUtc,
        isSynthetic: true,
        ec2Assessments: [],
        lambdaAssessments: [],
        extraEntries: entries,
        extraEvidence: allEvidence,
        fundingForecast: null,
      });
      expect(mixedBoard.reportOrigin).toBe('mixed-real-and-synthetic');
      expect(mixedBoard.summary.realIncidentCount).toBe(1);
      expect(mixedBoard.summary.syntheticIncidentCount).toBe(1);
      expect(mixedBoard.items.some((i) => !i.isSynthetic && i.dataOrigin === 'real')).toBe(true);
      expect(mixedBoard.summary.totalObservedHourlyBurnUsd.displayUsd).toBe(expectedBurn);
      const mixedMd = formatCommonIncidentBoardMarkdown({
        freeBoard: mixedBoard,
        paidBoard: mixedBoard,
      });
      expect(mixedMd).not.toMatch(/live incidents/i);
      expect(mixedMd).toContain('[REAL]');
      expect(mixedMd).toContain('[SYNTHETIC]');
      expect(mixedMd).toContain('simulated-approval:');
    }

    // Synthetic row attempting to share the same incidentId/dedupeKey as a real observation MUST reject
    expect(() =>
      buildCommonIncidentBoard({
        accountAlias: WINTER_FEST_ACCOUNT,
        accountMode: 'free',
        generatedAtUtc: refUtc,
        isSynthetic: true,
        ec2Assessments: [],
        lambdaAssessments: [],
        extraEntries: [cwReal, { ...cwSynth, incidentId: cwReal.incidentId }],
        extraEvidence: allEvidence,
        fundingForecast: null,
      }),
    ).toThrow(ContractValidationError);
  });

  it('evaluates same EC2 lifecycle+idle at 22:16Z and 22:17Z, projects winning revision evidence cleanly in both orders, and rejects conflicts among selected records (FR-10 / S01)', async () => {
    const ec2Events = buildWinterFestEc2StateEvents();
    const collected = await collectEc2CreationEvents({
      events: ec2Events.rehearsalEvents,
      accountAlias: WINTER_FEST_ACCOUNT,
      region: WINTER_FEST_REGION,
      instanceMappings: buildWinterFestEc2FixtureMappings(),
      receivedAtByEventId: ec2Events.receivedAtByEventId,
      defaultReceivedAtUtc: '2026-12-18T18:00:20Z',
      maxObservationAgeSeconds: 86_400,
      isSynthetic: true,
    });
    const intent = {
      schemaVersion: SCHEMA_VERSION_V1,
      intentRevision: 1,
      accountAlias: WINTER_FEST_ACCOUNT,
      region: WINTER_FEST_REGION,
      resourceId: REHEARSAL_EC2_RESOURCE_ID,
      service: 'aws-ec2' as const,
      protectionStatus: 'opted-in' as const,
      protectedWindows: [{ startUtc: '2026-12-18T18:00:00Z', endUtc: '2026-12-18T21:00:00Z' }],
      plannedWorkWindows: [{ startUtc: '2026-12-18T16:00:00Z', endUtc: '2026-12-18T17:30:00Z' }],
      optedInActions: ['stop-ec2-instance' as const],
      expectedState: 'stopped' as const,
      updatedBy: 'winter-fest-tech-lead',
      updatedAtUtc: '2026-12-18T15:00:00Z',
    };
    const activitySnapshot = {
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
      source: 'cloudwatch-ec2-metrics' as const,
    };

    const ec2At2216 = evaluateEc2CreationIncident({
      observations: collected.observations,
      priorDuplicatesCollapsed: collected.duplicateEventsCollapsed,
      additionalEvidence: collected.evidence,
      inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
      referenceUtc: '2026-12-18T22:16:00Z',
      horizonHours: 18,
      activitySnapshot,
      intent,
    });
    const ec2At2217 = evaluateEc2CreationIncident({
      observations: collected.observations,
      priorDuplicatesCollapsed: collected.duplicateEventsCollapsed,
      additionalEvidence: collected.evidence,
      inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
      referenceUtc: '2026-12-18T22:17:00Z',
      horizonHours: 18,
      activitySnapshot,
      intent,
    });

    for (const pair of [
      [ec2At2216, ec2At2217],
      [ec2At2217, ec2At2216],
    ]) {
      const board = buildCommonIncidentBoard({
        accountAlias: WINTER_FEST_ACCOUNT,
        accountMode: 'free',
        generatedAtUtc: '2026-12-18T22:17:00Z',
        isSynthetic: true,
        ec2Assessments: pair,
        lambdaAssessments: [],
        fundingForecast: null,
      });
      expect(board.summary.totalIncidents).toBe(1);
      expect(board.items).toHaveLength(1);
      expect(board.items[0]?.timestamps.lastObservedUtc).toBe('2026-12-18T22:17:00Z');
      expect(board.ec2Inventory).toHaveLength(1);

      const boardEvidenceIds = new Set(board.evidence.map((e) => e.evidenceId));
      for (const evId of board.items[0]!.evidenceIds) {
        expect(boardEvidenceIds.has(evId)).toBe(true);
      }
      // Superseded 22:16Z decision-time evidence must NOT be leaked onto the board
      for (const ev of board.evidence) {
        if (ev.kind === 'ec2-inventory' || ev.kind === 'ec2-activity') {
          expect(ev.freshness.evaluatedAtUtc).toBe('2026-12-18T22:17:00Z');
        }
      }
    }

    // Selected records that genuinely conflict on the same evidenceId MUST still throw ConflictingEvidenceId
    const secondResourceEv = {
      ...ec2At2217.evidence[0]!,
      resourceId: LIVESTREAM_EC2_RESOURCE_ID,
      summary: 'Tampered duplicate evidence definition on a distinct selected record',
    };
    expect(() =>
      buildCommonIncidentBoard({
        accountAlias: WINTER_FEST_ACCOUNT,
        accountMode: 'free',
        generatedAtUtc: '2026-12-18T22:17:00Z',
        isSynthetic: true,
        ec2Assessments: [ec2At2217],
        lambdaAssessments: [],
        extraEvidence: [secondResourceEv],
        fundingForecast: null,
      }),
    ).toThrow(ContractValidationError);
  });

  it('excludes synthetic rows from real burn and avoidable-spend totals on mixed boards across distinct resources in both orders while keeping synthetic-only demo intact (FR-24 / FR-08)', async () => {
    const view = await runDec17MilestoneCommonView();
    const ec2SynthRehearsal = view.freeBoard.items.find(
      (i) => i.service === 'aws-ec2' && i.resourceId === REHEARSAL_EC2_RESOURCE_ID,
    )!;
    const ec2SynthProtected = view.freeBoard.items.find(
      (i) => i.service === 'aws-ec2' && i.resourceId === LIVESTREAM_EC2_RESOURCE_ID,
    )!;

    // Resource A = REAL EC2 ($0.05/hr, optional real avoidable), Resource B = SYNTHETIC EC2 ($0.11/hr +/or synthetic avoidable $0.75)
    const realEc2ResourceA = {
      ...ec2SynthRehearsal,
      incidentId: 'inc-real-ec2-res-a',
      dedupeKey: `${ec2SynthRehearsal.dedupeKey}:real-res-a`,
      isSynthetic: false,
      dataOrigin: 'real' as const,
      status: 'below-threshold' as const,
      pendingDecision: {
        ...ec2SynthRehearsal.pendingDecision,
        action: null,
        proposalId: null,
        proposalDigest: null,
        approvalClassification: 'live-non-actionable' as const,
        decisionReason: 'Real EC2 observation at $0.05/hr.',
      },
      costImpact: {
        ...ec2SynthRehearsal.costImpact,
        observedHourlyCostUsd: {
          currency: 'USD' as const,
          exactUsd: '0.05',
          displayUsd: '0.05',
          roundedCents: 5,
          roundingMode: 'HALF_UP' as const,
        },
        modeledAvoidableSpendUsd: null,
      },
      timeline: ec2SynthRehearsal.timeline.map((step) => ({ ...step, isSynthetic: false })),
    };

    const synthEc2ResourceB = {
      ...ec2SynthProtected,
      incidentId: 'inc-synth-ec2-res-b',
      dedupeKey: `${ec2SynthProtected.dedupeKey}:synth-res-b`,
      isSynthetic: true,
      dataOrigin: 'synthetic' as const,
      status: 'awaiting-approval' as const,
      pendingDecision: {
        ...ec2SynthRehearsal.pendingDecision,
        action: 'stop-ec2-instance' as const,
        approvalClassification: 'simulated-approval' as const,
      },
      costImpact: {
        ...ec2SynthProtected.costImpact,
        observedHourlyCostUsd: {
          currency: 'USD' as const,
          exactUsd: '0.11',
          displayUsd: '0.11',
          roundedCents: 11,
          roundingMode: 'HALF_UP' as const,
        },
        modeledAvoidableSpendUsd: {
          currency: 'USD' as const,
          exactUsd: '0.75',
          displayUsd: '0.75',
          roundedCents: 75,
          roundingMode: 'HALF_UP' as const,
        },
      },
    };

    // Mixed board across DISTINCT resources in both input orders:
    // $0.05/hr real burn MUST NOT become $0.16/hr, and synthetic $0.75 avoidable MUST NOT contaminate totals
    for (const pair of [
      [realEc2ResourceA, synthEc2ResourceB],
      [synthEc2ResourceB, realEc2ResourceA],
    ]) {
      const mixedDistinct = buildCommonIncidentBoard({
        accountAlias: WINTER_FEST_ACCOUNT,
        accountMode: 'free',
        generatedAtUtc: refUtc,
        isSynthetic: true,
        ec2Assessments: [],
        lambdaAssessments: [],
        extraEntries: pair,
        extraEvidence: view.freeBoard.evidence,
        fundingForecast: null,
      });
      expect(mixedDistinct.reportOrigin).toBe('mixed-real-and-synthetic');
      expect(mixedDistinct.summary.totalIncidents).toBe(2);
      expect(mixedDistinct.summary.realIncidentCount).toBe(1);
      expect(mixedDistinct.summary.syntheticIncidentCount).toBe(1);
      expect(mixedDistinct.summary.totalObservedHourlyBurnUsd.displayUsd).toBe('0.05');
      expect(mixedDistinct.summary.totalModeledAvoidableSpendUsd.displayUsd).toBe('0.00');
    }

    // Separate funding forecast provenance from board rows (real rows + synthetic forecast vs real forecast vs none)
    const realForecast = {
      ...view.freeBoard.fundingForecast!,
      isSynthetic: false,
    };
    const realRowsWithSynthForecast = buildCommonIncidentBoard({
      accountAlias: WINTER_FEST_ACCOUNT,
      accountMode: 'free',
      generatedAtUtc: refUtc,
      isSynthetic: false,
      ec2Assessments: [],
      lambdaAssessments: [],
      extraEntries: [realEc2ResourceA],
      extraEvidence: view.freeBoard.evidence,
      fundingForecast: view.freeBoard.fundingForecast,
    });
    expect(realRowsWithSynthForecast.reportOrigin).toBe('real-observations');
    expect(realRowsWithSynthForecast.fundingForecastProvenance).toBe('synthetic');
    expect(realRowsWithSynthForecast.isSynthetic).toBe(true);

    const mixedRowsWithRealForecast = buildCommonIncidentBoard({
      accountAlias: WINTER_FEST_ACCOUNT,
      accountMode: 'free',
      generatedAtUtc: refUtc,
      isSynthetic: false,
      ec2Assessments: [],
      lambdaAssessments: [],
      extraEntries: [realEc2ResourceA, synthEc2ResourceB],
      extraEvidence: view.freeBoard.evidence,
      fundingForecast: realForecast,
    });
    expect(mixedRowsWithRealForecast.reportOrigin).toBe('mixed-real-and-synthetic');
    expect(mixedRowsWithRealForecast.fundingForecastProvenance).toBe('real');
    expect(mixedRowsWithRealForecast.summary.totalObservedHourlyBurnUsd.displayUsd).toBe('0.05');
    const mixedRealForecastMd = formatCommonIncidentBoardMarkdown({
      freeBoard: mixedRowsWithRealForecast,
      paidBoard: view.paidBoard,
    });
    expect(mixedRealForecastMd).toContain('Forecast Provenance: real');
    expect(mixedRealForecastMd).toContain('[REAL FORECAST]');
    expect(mixedRealForecastMd).toContain('[SYNTHETIC SIMULATION FORECAST]');
    expect(mixedRealForecastMd).toContain('Real-Only Observed Hourly Burn: $0.05/hr');

    // Forged fundingForecastProvenance MUST be rejected at schema boundary
    expect(() =>
      parseWithBoundary('CommonIncidentBoard', CommonIncidentBoardSchema, {
        ...realRowsWithSynthForecast,
        fundingForecastProvenance: 'real',
      }),
    ).toThrow(ContractValidationError);

    // Synthetic-only demo totals MUST remain intact
    expect(view.freeBoard.reportOrigin).toBe('synthetic-fixture');
    expect(view.freeBoard.fundingForecastProvenance).toBe('synthetic');
    expect(view.freeBoard.summary.totalObservedHourlyBurnUsd.displayUsd).toBe('30.28');
    expect(view.freeBoard.summary.totalModeledAvoidableSpendUsd.displayUsd).toBe('360.49');
  });
});
