export interface OperatorSessionSummary {
  readonly signedIn: boolean;
  readonly actorId: string | null;
  readonly issuer: string;
  readonly audience: string;
  readonly mfaAssured: boolean;
  readonly mfaAssurance?: 'claim-amr' | 'pool-required-totp' | null;
  readonly roles: readonly string[];
  readonly expiresAtUtc: string | null;
}

export interface OnboardingProfile {
  readonly accountAlias: string;
  readonly region: string;
  readonly monitoredRegions?: readonly string[];
  readonly accountMode: 'free' | 'paid';
  readonly monthlyBudgetUsd: number | null;
  readonly creditRemainingUsd: number | null;
  readonly creditGrantTotalUsd?: number | null;
  readonly creditExpiresAtUtc: string | null;
  readonly protectionStatus: 'opted-in' | 'protected' | 'unmanaged';
  readonly protectedWindowSummary: string;
  readonly notificationContact?: string;
  readonly mutationsEnabled: boolean;
}

export interface MoneyView {
  readonly exactUsd: string;
  readonly displayUsd: string;
  readonly currency: string;
}

export interface EvidenceItem {
  readonly evidenceId: string;
  readonly resourceId: string;
  readonly kind: string;
  readonly summary: string;
  readonly measuredValue: string;
  readonly unit: string;
  readonly window: { readonly startUtc: string; readonly endUtc: string } | null;
  readonly freshness: {
    readonly status: 'fresh' | 'stale' | 'missing' | string;
    readonly observedAtUtc: string;
    readonly ageSeconds: number;
    readonly maxAgeSeconds: number;
  };
}

export interface WaitingWorkImpactView {
  readonly triggerType: string;
  readonly queueName: string | null;
  readonly queuedItems: number | null;
  readonly oldestItemAgeSeconds: number | null;
  readonly arrivalRatePerMinute: number | null;
  readonly cappedThroughputPerMinute: number | null;
  readonly backlogTrend: 'draining' | 'growing' | 'halted' | 'not-applicable';
  readonly estimatedDrainMinutesForCurrentBacklog: number | null;
  readonly throttlingRisk: 'none' | 'moderate' | 'high' | 'complete-throttle';
  readonly recoveryWarning: string;
}

export interface IncidentView {
  readonly incidentId: string;
  readonly accountAlias: string;
  readonly region: string;
  readonly resourceId: string;
  readonly service: string;
  readonly status: string;
  readonly severity: string;
  readonly firstObservedUtc: string;
  readonly lastObservedUtc: string;
  readonly detectorVersion: string;
  readonly priceVersion: string;
  readonly evidenceIds: readonly string[];
  readonly blockedReasons: readonly string[];
  readonly explanation: string;
  readonly isSynthetic: boolean;
  readonly baselineComparison: {
    readonly observedDurationHours: string;
    readonly observedRequestsPerHour: number;
    readonly baselineRequestsPerHour: number;
    readonly requestMultiplier: string;
    readonly observedHourlyCostUsd: MoneyView;
    readonly baselineHourlyCostUsd: MoneyView;
    readonly hourlyIncreaseUsd: MoneyView;
    readonly projectedHorizonGrossCostUsd: MoneyView;
    readonly exceedsSpikeThreshold: boolean;
  };
  readonly waitingWorkImpact: WaitingWorkImpactView | null;
}

export interface ProposalView {
  readonly proposalId: string;
  readonly incidentId: string;
  readonly accountAlias: string;
  readonly region: string;
  readonly resourceId: string;
  readonly mode: 'ask';
  readonly dryRun: boolean;
  readonly action: string;
  readonly parameters: {
    readonly reservedConcurrentExecutions: number;
  };
  readonly observedPreState: {
    readonly reservedConcurrentExecutions: number | null;
    readonly configVersion: string;
  };
  readonly expectedEffects: {
    readonly horizonHours: string;
    readonly baselineHorizonCostUsd: MoneyView;
    readonly cappedHorizonResidualCostUsd: MoneyView;
    readonly estimatedAvoidableCostUsd: MoneyView;
    readonly residualChargesNote: string;
    readonly undoLimitsNote: string;
  };
  readonly waitingWorkImpact: WaitingWorkImpactView;
  readonly citedEvidenceIds: readonly string[];
  readonly policyVersion: string;
  readonly expiresAtUtc: string;
  readonly proposalDigest: string;
}

export interface ForecastView {
  readonly forecastId: string;
  readonly accountMode: 'free' | 'paid';
  readonly referenceUtc: string;
  readonly scenario: 'baseline' | 'proposed-cap';
  readonly estimatedHourlyBurnUsd: MoneyView;
  readonly projectedHorizonGrossUsd: MoneyView;
  readonly modeledAvoidableSpendUsd: MoneyView | null;
  readonly coverage: {
    readonly status: string;
    readonly freshObservationCount: number;
  };
  readonly freeRunway: {
    readonly availableCreditsUsd: MoneyView;
    readonly creditsObservedAtUtc: string;
    readonly planExpiresAtUtc: string;
    readonly modeledDepletionAtUtc: string | null;
    readonly effectiveRunwayEndUtc: string | null;
    readonly limitingFactor: string;
    readonly runwayStatus: string;
    readonly eventReserveStatus: {
      readonly slotName: string;
      readonly slotInterval: { readonly startUtc: string; readonly endUtc: string };
      readonly reservedUsd: MoneyView;
      readonly projectedRemainingAtSlotStartUsd: MoneyView;
      readonly projectedShortfallUsd: MoneyView;
      readonly canCoverReserve: boolean;
    } | null;
  } | null;
  readonly paidExposure: {
    readonly budgetPeriod: { readonly startUtc: string; readonly endUtc: string };
    readonly budgetLimitUsd: MoneyView | null;
    readonly billedToDateUsd: MoneyView;
    readonly billingWatermarkUtc: string;
    readonly totalPeriodGrossUsd: MoneyView;
    readonly projectedGrantAppliedUsd: MoneyView;
    readonly projectedNetCashExposureUsd: MoneyView;
    readonly budgetHeadroomUsd: MoneyView | null;
  } | null;
}

export interface ProtectedWorkloadSummary {
  readonly resourceId: string;
  readonly displayName: string;
  readonly windowLabel: string;
  readonly protectionStatus: 'protected' | 'opted-in' | 'unmanaged';
  readonly policyDecision: string;
  readonly lastOutcome: string;
  readonly reservedBudgetUsd?: string;
  readonly observedHourlyCostUsd?: string;
  readonly unchangedStateConfirmed: boolean;
}

export interface InvestigationSummary {
  readonly source: 'deterministic' | 'strands';
  readonly fallbackReason: string | null;
  readonly summary: string;
  readonly citedEvidenceIds: readonly string[];
}

export interface AuditHistoryEntry {
  readonly sequence: number;
  readonly phase: string;
  readonly outcome: string;
  readonly reason: string;
  readonly recordedAtUtc: string;
  readonly actorOrPolicyRef?: string;
  readonly proposalDigest?: string;
  readonly previousDigest?: string;
  readonly entryDigest?: string;
}

export interface IncidentRevisionView {
  readonly incidentId: string;
  readonly revision: number;
  readonly resourceId: string;
  readonly status: string;
  readonly provenance: 'aws-live' | 'synthetic-fixture';
  readonly outstandingQuestion: string | null;
  readonly recordedAtUtc: string;
}

export interface PolicySummaryView {
  readonly policyId: string;
  readonly policyVersion: string;
  readonly status: 'active' | 'revoked' | 'expired';
  readonly summary: string;
}

export interface DashboardNotification {
  readonly id: string;
  readonly severity: 'info' | 'warning' | 'critical';
  readonly message: string;
  readonly recordedAtUtc: string;
}

export interface DashboardState {
  readonly provenance: 'aws-live' | 'synthetic-fixture';
  readonly executionId?: string;
  readonly session: OperatorSessionSummary;
  readonly onboarding: OnboardingProfile;
  readonly incident: IncidentView | null;
  readonly investigation?: InvestigationSummary | null;
  readonly protectedWorkloads?: readonly ProtectedWorkloadSummary[];
  readonly revisions?: readonly IncidentRevisionView[];
  readonly auditHistory?: readonly AuditHistoryEntry[];
  readonly policies?: readonly PolicySummaryView[];
  readonly cedarPolicyText?: string;
  readonly earnedAutonomy?: {
    readonly cleanApprovals: number;
    readonly requiredApprovals: number;
    readonly standingPolicyEligible: boolean;
  };
  readonly evidence: readonly EvidenceItem[];
  readonly proposal: ProposalView | null;
  readonly proposalStatus?:
    | 'pending'
    | 'approval-delivery-pending'
    | 'approval-dispatched'
    | 'verified-applied'
    | 'action-failed'
    | 'action-held'
    | 'declined'
    | 'undo-delivery-pending'
    | 'undo-dispatched'
    | 'undo-verified'
    | 'undo-conflict';
  readonly undoRequest?: Record<string, unknown> | null;
  readonly forecast: ForecastView | null;
  readonly notifications: readonly DashboardNotification[];
}
