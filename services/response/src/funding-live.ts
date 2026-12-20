// Live Free-plan credit refresh for scheduled investigations.
//
// Setup records a trusted Free-plan funding snapshot once; the forecaster
// marks it stale after maxSnapshotAgeSeconds (one hour). A production sweep
// therefore re-reads the remaining credits from the Free Tier API on every run
// and forecasts with a fresh observation. Only the observed fields change
// (credits, observation time, plan expiry); trusted settings such as
// eligibleServices, maxSnapshotAgeSeconds and the event reserve are kept.
// A failed or non-Free read leaves the stored snapshot untouched, so the
// forecaster still reports it as stale (fail closed, never a guessed balance).

import { FreeTierClient, GetAccountPlanStateCommand } from '@aws-sdk/client-freetier';
import { parseFunding, type Funding } from '@credit-guard/contracts';

export interface FreePlanState {
  readonly planType: string;
  readonly remainingCreditsUsd: string | null;
  readonly expiresAtUtc: string | null;
}

export interface FreePlanStateReader {
  read(): Promise<FreePlanState | null>;
}

const DECIMAL = /^\d+(\.\d+)?$/;

/** Returns stored funding with a fresh Free-plan observation, or stored unchanged. */
export function refreshFreePlanFunding(
  stored: Funding,
  live: FreePlanState | null,
  observedAtUtc: string,
): Funding {
  if (stored.accountMode !== 'free' || !live || live.planType !== 'FREE') return stored;
  if (live.remainingCreditsUsd === null || !DECIMAL.test(live.remainingCreditsUsd)) return stored;
  if (live.expiresAtUtc === null || Number.isNaN(Date.parse(live.expiresAtUtc))) return stored;
  return parseFunding({
    ...stored,
    source: 'aws-freetier-api',
    isManualInput: false,
    availableCreditsUsd: live.remainingCreditsUsd,
    creditsObservedAtUtc: observedAtUtc,
    planExpiresAtUtc: new Date(live.expiresAtUtc).toISOString(),
  });
}

export function createAwsSdkFreePlanStateReader(): FreePlanStateReader {
  // The Free Tier API is served from us-east-1 only.
  const client = new FreeTierClient({ region: 'us-east-1' });
  return {
    async read() {
      const out = await client.send(new GetAccountPlanStateCommand({}));
      const credits = out.accountPlanRemainingCredits;
      return {
        planType: String(out.accountPlanType ?? ''),
        remainingCreditsUsd:
          credits && credits.unit === 'USD' && typeof credits.amount === 'number' && Number.isFinite(credits.amount)
            ? String(credits.amount)
            : null,
        expiresAtUtc: out.accountPlanExpirationDate ? out.accountPlanExpirationDate.toISOString() : null,
      };
    },
  };
}
