# Capability register

Initial state for every row is **Planned**. Record the first real run here and link its redacted evidence. Use Planned → Implemented → Replay verified → AWS verified as applicable. An AWS-only dependency may be Blocked with its reason. Report partial coverage by account mode, service and region. Planning and documentation checks do not advance runtime status.

| Bible ID | Capability and acceptance check | Workstream | Status |
| --- | --- | --- | --- |
| FR-01 | One-command install from a fresh account, reachable dashboard, elapsed time recorded against 15 minutes | Platform | Planned |
| FR-02 | Wizard persists account mode, regions, coverage, budget/credits, contact and protection. Defaults Ask and dry-run | Experience | Planned |
| FR-03 | Creation observation yields priced inventory, record event-to-arrival and arrival-to-inventory separately. Target median processing ≤2 min | Detection | Planned |
| FR-04 | Version rates for ≥12 meter kinds. Compare 10 reference configs to Pricing Calculator, target ≤15% error per comparable estimate | Detection | Planned |
| FR-05 | Five-minute scans and one-minute drill-down where supported, with metering and fallback | Detection | Planned |
| FR-06 | Usage spikes trigger for meaningful projected impact, evaluate benign bursts and sensitivity | Detection | Planned |
| FR-07 | Forgotten-resource detector combines age, observed activity and declared work windows. Evidence cites each signal | Detection | Planned |
| FR-08 | Free and Paid views show hourly burn, 24h projection, coverage and uncertainty. Verify expiry, zero burn and zero credits | Experience | Planned |
| FR-09 | Daily like-for-like reconciliation flags >30% drift. Show absolute delta and handle zero denominator explicitly | Detection | Planned |
| FR-10 | Duplicate deliveries produce one incident in the 30-minute merge window. Separate accounts/regions retain their own incidents | Platform | Planned |
| FR-11 | Deterministic explanation cites evidence. Optional Bedrock enrichment must pass validation. Model outage yields usable explanation | Detection | Planned |
| FR-12 | Incident card previews effect, residual charges, affected users and undo limits | Response | Planned |
| FR-13 | Dashboard and email show the same incident, with measured delivery delay and authenticated action link | Experience | Planned |
| FR-14 | Single-use approval binds operator, target, proposal digest and expiry. Replay fails | Response | Planned |
| FR-15 | Duplicate workflow attempts cause one effective action. Read-back confirms outcome or locks uncertain target | Response | Planned |
| FR-16 | Restore captured pre-state after compare-and-check. Detect concurrent human changes | Response | Planned |
| FR-17 | Suppress actionable alerts during planned work. Keep underlying usage and expiry visible | Response | Planned |
| FR-18 | Every write path, including undo, evaluates policy. Deny missing context or policy errors | Response | Planned |
| FR-19 | Refuse protected resources, live workloads and Guard infrastructure at execution time | Response | Planned |
| FR-20 | After three clean approvals offer revocable, bounded permission. Prove explicit acceptance and expiry | Response | Planned |
| FR-21 | Only opted-in brake may act after configured timeout and fresh policy checks. Global pause takes priority | Response | Planned |
| FR-22 | Dry-run displays proposal without mutating. Global pause blocks subsequent writes across workers | Response | Planned |
| FR-23 | Audit verifier detects altered event or broken sequence against retained checkpoint | Platform | Planned |
| FR-24 | Seeded scenarios produce reproducible Markdown/CSV with version, cost, sample size and provenance | Platform | Planned |
| FR-25 | Dashboard supports onboarding, incident, approval, undo, windows, policies and history on a 390px viewport and keyboard | Experience | Planned |
| FR-26 | Display monitor cost by service, interval and source. Compare against explicit dollar target | Platform | Planned |
| EXT-01 | Forecast reserve through next winter-fest slot. Compare waiting vs pausing over identical horizon | Experience | Planned |
| EXT-02 | Model grant expiry, service eligibility and cash overage for a Paid account in S05 | Detection | Planned |
| EXT-03 | Coverage view identifies missing prices, stale partitions and unknown inputs, with evidence links | Experience | Planned |
| EXT-04 | Replay previous forecast with frozen inputs and show how later billed values explain drift | Platform | Planned |
| EXT-05 | Cover Bedrock, NAT/egress, RDS, API throttles and logs with explicit action eligibility per configuration | Detection / Response | Planned |
| EXT-06 | Add regional collectors and optional chat notifications. Prove regional isolation and authenticated approval flow | Platform / Experience | Planned |

## Evidence entry

For each update record requirement, scenario, account mode, region, commit, UTC window, environment (local/replay/live), result, evidence path and unresolved limits. Summarize failed attempts and unknowns. Link the [run log](evidence-log.md).
