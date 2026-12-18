# Capability register

Track evidence by account mode, service and region. [R06–R08](evidence-log.md) describe the 18 December review snapshot. A partial result covers only the listed behavior. Blocked marks a failed acceptance check. The first scoped EC2 AWS lifecycle pilot has produced live evidence (R14). See the [team briefing](team-brief-2026-12-18.md).

| Bible ID | Capability and acceptance check | Workstream | Status |
| --- | --- | --- | --- |
| FR-01 | One-command install from a fresh account, reachable dashboard, elapsed time recorded against 15 minutes | Platform | Partial live R14 · scoped EC2 deployment succeeded using a private asset and dedicated identity. Dashboard and full one-command installation open |
| FR-02 | Wizard persists account mode, regions, coverage, budget/credits, contact and protection. Defaults Ask and dry-run | Experience | Planned |
| FR-03 | Creation observation yields priced inventory, record event-to-arrival and arrival-to-inventory separately. Target median processing ≤2 min | Detection | Partial live R14 · four real EC2 lifecycle records in 0–4 seconds, versioned Price List pricing and redacted inventory. Broader repeatability and production creation attribution open |
| FR-04 | Version rates for ≥12 meter kinds. Compare 10 reference configs to Pricing Calculator, target ≤15% error per comparable estimate | Detection | Partial live R14 · t3.micro and gp3 AWS Price List rates; 5 meter kinds in replay. ≥12 meters and 10 reference configurations open |
| FR-05 | Five-minute scans and one-minute drill-down where supported, with metering and fallback | Detection | Partial local R06 · CloudWatch sweep and resolution checks. Scheduling and cost open |
| FR-06 | Usage spikes trigger for meaningful projected impact, evaluate benign bursts and sensitivity | Detection | Partial replay R06 · Lambda spike and benign burst. Sensitivity calibration open |
| FR-07 | Forgotten-resource detector combines age, observed activity and declared work windows. Evidence cites each signal | Detection | Partial replay R06 · age, windows and fresh idle checks. Live intent and activity feed open |
| FR-08 | Free and Paid views show hourly burn, 24h projection, coverage and uncertainty. Verify expiry, zero burn and zero credits | Experience | Partial replay R10 · eligibility, partial cutoff and snapshot revisions pass locally. Dashboard and live funding open |
| FR-09 | Daily like-for-like reconciliation flags >30% drift. Show absolute delta and handle zero denominator explicitly | Detection | Planned · immutable input revisions needed for comparison (R08) |
| FR-10 | Duplicate deliveries produce one incident in the 30-minute merge window. Separate accounts/regions retain their own incidents | Platform | Partial replay R12 · scoped board dedupe and durable response keys. Cross-invocation incident merge/wake still open |
| FR-11 | Deterministic explanation cites evidence. Optional Bedrock enrichment must pass validation. Model outage yields usable explanation | Detection | Partial replay R13 · deterministic and actual Strands loop with scripted model, scoped tools and outage fallback. Live Bedrock and scheduled wake open |
| FR-12 | Incident card previews effect, residual charges, affected users and undo limits | Response | Partial replay R06 · CLI preview for EC2 and Lambda. Operator card open |
| FR-13 | Dashboard and email show the same incident, with measured delivery delay and authenticated action link | Experience | Planned |
| FR-14 | Single-use approval binds operator, target, proposal digest and expiry. Replay fails | Response | Partial replay R12 · trusted identity, single-use callback and persistent approval/outbox SDK adapter. Authenticated cloud endpoint open |
| FR-15 | Duplicate workflow attempts cause one effective action. Read-back confirms outcome or locks uncertain target | Response | Partial replay R12 · conditional DynamoDB transactions exercised via fake transport, persisted restart recovery and one lock winner. Live workers and storage proof open |
| FR-16 | Restore captured pre-state after compare-and-check. Detect concurrent human changes | Response | Partial replay R12 · digest-bound undo and exact restoration tested locally. Live worker and health proof open |
| FR-17 | Suppress actionable alerts during planned work. Keep underlying usage and expiry visible | Response | Partial replay R06 · protected and planned windows. Live alerts open |
| FR-18 | Every write path, including undo, evaluates policy. Deny missing context or policy errors | Response | Partial local R12 · conditional dispatch and restricted response table roles. Real Cedar engine open |
| FR-19 | Refuse protected resources, live workloads and Guard infrastructure at execution time | Response | Partial replay R06 · protected denial. Fresh trusted reload and IAM scoping open |
| FR-20 | After three clean approvals offer revocable, bounded permission. Prove explicit acceptance and expiry | Response | Partial local R06 · standing policy helper. Trusted acceptance and revocation open |
| FR-21 | Only opted-in brake may act after configured timeout and fresh policy checks. Global pause takes priority | Response | Planned · local flag check only. Timed opt-in brake open |
| FR-22 | Dry-run displays proposal without mutating. Global pause blocks subsequent writes across workers | Response | Partial replay R12 · dry-run, pause during reads and reservation, conditional persisted checks. Live concurrency and control plane open |
| FR-23 | Audit verifier detects altered event or broken sequence against retained checkpoint | Platform | Partial replay R12 · conditional persistent audit head and chained records. Live checkpoints open |
| FR-24 | Seeded scenarios produce reproducible Markdown/CSV with version, cost, sample size and provenance | Platform | Partial replay R06 · CLI Markdown and JSON with provenance. CSV and measured benchmark open |
| FR-25 | Dashboard supports onboarding, incident, approval, undo, windows, policies and history on a 390px viewport and keyboard | Experience | Planned |
| FR-26 | Display monitor cost by service, interval and source. Compare against explicit dollar target | Platform | Planned |
| EXT-01 | Forecast reserve through next winter-fest slot. Compare waiting vs pausing over identical horizon | Experience | Partial replay R06 · Free slot reserve and capped horizon. Integrated comparison open |
| EXT-02 | Model grant expiry, service eligibility and cash overage for a Paid account in S05 | Detection | Partial replay R10 · grant expiry, eligibility and duplicate-lot regression pass. Live funding open |
| EXT-03 | Coverage view identifies missing prices, stale partitions and unknown inputs, with evidence links | Experience | Partial replay R06 · CLI gaps and evidence. Dashboard open |
| EXT-04 | Replay previous forecast with frozen inputs and show how later billed values explain drift | Platform | Partial replay R10 · immutable input revisions; billing reconciliation and frozen replay persistence open |
| EXT-05 | Cover Bedrock, NAT/egress, RDS, API throttles and logs with explicit action eligibility per configuration | Detection / Response | Planned |
| EXT-06 | Add regional collectors and optional chat notifications. Prove regional isolation and authenticated approval flow | Platform / Experience | Partial local R06 · region checks only. Multi-region operation and chat open |

## Evidence entry

For each update record requirement, scenario, account mode, region, commit, UTC window, environment (local/replay/live), result, evidence path and unresolved limits. Summarize failed attempts and unknowns. Link the [run log](evidence-log.md).
