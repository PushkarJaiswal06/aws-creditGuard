# Credit Guard: Project Bible

**Event:** WeMakeDevs x AWS Winter Hacks, Thursday 17 Dec 2026 08:00 IST to Sunday 20 Dec 2026 23:59 IST. Online, India. Teams of 1 to 4.

**Version:** 1.0, written 8 Dec 2026.

**Contains no project code.** This is a planning document for the builder and the builder's AI coding agent.

## 0. How to use this document

- **Sections 1 to 6** decide WHAT and WHY: summary, verified facts, brainstorm, critique, positioning, PRD.
- **Sections 7 to 16** decide HOW: architecture, specs, security, evaluation.
- **Sections 17 to 21** decide WHEN and HOW TO SHIP: stack, build plan, demo, risks, cost.
- **Section 22** is the brief for your coding agent. Paste it into the repo root on day one.
- **\[VERIFY Vn\]** marks something I could not confirm from documentation. Every one is listed in section 2.2 with a way to check it. Do not build on an unverified assumption without a fallback.
- **\[TARGET\]** marks a goal. Nothing in this document is a measured result.
- **Rules.** The event page says project work starts when the clock does, and the project must be started during the event. Keep the project repo empty until 08:00 IST on 17 Dec. Practise AWS in a throwaway scratch account and repo that you do not reuse. Ask on the WeMakeDevs Discord whether committing planning docs early is fine. Safe default: paste this document into the repo after the start. \[VERIFY V14\]
- **Honesty rule for the demo and writeup.** Every number must come from a run you can reproduce. A modeled number must be labelled "modeled".

## 1. One-page summary

**One-liner.** Credit Guard is an open-source guard you deploy into your own AWS account with one command. It catches forgotten and runaway spend within minutes, shows how many days of credits you have left, explains the cause with evidence, and applies reversible fixes under rules you control.

**The problem, in verified facts**

- New AWS accounts get a $100 sign-up credit and can earn up to $100 more. The Free plan ends after six months or when credits run out, whichever comes first. The account is then closed, with data kept for 90 days. On the Paid plan, usage beyond credits is billed.
- Native cost controls lag. Budgets data refreshes up to three times a day, typically 8 to 12 hours apart. Cost Anomaly Detection relies on Cost Explorer data with up to 24 hours of delay, and a new monitor needs about 24 hours before it starts detecting.
- Illustration with hypothetical numbers: a resource that bills $1 per hour burns $24 a day, which is 12% of a $200 credit, and can run for most of a day before either native tool reacts.

**What it does**

1. **Runway.** Burn rate in dollars per hour, days of credit left, and the Free-plan clock.
2. **Detect.** Prices expensive resources the moment they are created, watches usage metrics for anomalies, and alerts only when the projected dollar impact matters.
3. **Investigate.** Gathers evidence and writes a grounded explanation. Works with the LLM switched off.
4. **Act.** Proposes a reversible fix with a dry-run diff and an undo plan. One authenticated tap approves it.
5. **Earn autonomy.** After repeated clean approvals it proposes a narrow policy. A human accepts it. Every mutation passes a Cedar policy gate.
6. **Prove.** A hash-chained audit log, plus a built-in incident simulator and evaluation harness.

**Core insight.** Price at creation, rate at runtime, reconcile at billing. Billing data is the truth but arrives late. Creation events and usage metrics arrive in minutes. Combine them and check against billing daily.

**Rubric mapping** (the event's five judging criteria)

| Criterion | How Credit Guard scores | Evidence to show |
| --- | --- | --- |
| Idea and impact | A real person (a student or small team with finite credits) and a verified pain | Section 2 facts, runway screen, incident replay |
| Built on AWS | EventBridge, CloudTrail events, CloudWatch, Lambda, Step Functions, DynamoDB, Bedrock, SNS or SES, Cognito, S3 and CloudFront, plus the open-source Cedar | Architecture diagram, one-command deploy |
| Design and usability | One-command install, runway ring, one-tap approvals, plain-language incident cards | Demo video, mobile-friendly dashboard |
| Execution | End-to-end on real AWS incidents seeded at small scale | Live scenarios S01 to S05 in section 16 |
| Demo video | Problem, live catch, earned autonomy, evaluation table, AWS map in 3 minutes | Script in section 19 |

## 2. Ground truth

### 2.1 Facts checked against AWS documentation on 8 Dec 2026

| # | Fact | Design consequence |
| --- | --- | --- |
| F1 | Free plan: $100 credit plus up to $100 more. Ends at 6 months or credit exhaustion, then the account closes. Data is kept 90 days. Upgrading to Paid carries remaining credits over. Credits expire 12 months after account creation. | The product metric is credit runway, not only dollars. |
| F2 | Joining AWS Organizations or Control Tower on a Free plan upgrades the account to Paid and the Free Tier credits expire immediately. | The Guard must never require Organizations. Self-hosted, per-account install. Multi-account only through IAM roles, later. |
| F3 | The Free plan is limited to select services. | \[VERIFY V1\] The Guard's own stack must run on a Free-plan account, or you need a documented fallback. |
| F4 | Budgets data updates up to 3 times a day, 8 to 12 hours apart. Budget Actions can apply an IAM policy, apply an SCP (management account only), or target EC2 or RDS instances. Actions can require approval. You cannot target EC2 or RDS instances in another account. IAM and SCP actions reset at the next budget period. Instance actions do not reset. | Native tools can act, so never claim they cannot. Compete on speed, attribution, service-aware reversible actions, and runway. |
| F5 | Cost Anomaly Detection uses Cost Explorer data (up to 24 hours late). A new monitor needs about 24 hours. It names contributors by service, account, region and usage type. It integrates with EventBridge. | Same as F4. Use it as the modeled baseline. |
| F6 | Event rules: open theme, AWS mandatory, 3-minute demo video, no live demo, working beats polished. Top 10 students from top projects get fast-track Amazon interviews (2027 and 2028 batches). | Optimize for a working end-to-end slice and a strong video. |

Sources: docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/free-tier-plans.html; aws.amazon.com/free/faqs; aws.amazon.com/free/terms; docs.aws.amazon.com/cost-management/latest/userguide/budgets-managing-costs.html; docs.aws.amazon.com/cost-management/latest/userguide/manage-ad.html; docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/budgets-controls.html; wemakedevs.org/aws/winter.

### 2.2 VERIFY register (resolve these in scratch practice before 17 Dec)

| ID | Question | Why it matters | Fallback if the answer is bad |
| --- | --- | --- | --- |
| V1 | Which services (Bedrock, Step Functions, Cognito, CloudFront, SES, EventBridge Scheduler, KMS) work on a Free-plan account? | The whole stack must deploy on the judging account | Upgrade to Paid (credits carry over, overage billed) and set a hard Budget; say so in the writeup |
| V2 | Do CloudTrail management events reach the default EventBridge bus without a trail? What is the real delivery latency for RunInstances, CreateNatGateway, CreateFunction, PutFunctionConcurrency? | The creation-time detector depends on it | Hourly Describe sweeps plus 5-minute polling of key APIs |
| V3 | Which Bedrock models are available in your region (including cross-region inference profile IDs)? Which CloudWatch metrics and dimensions exist? Is model invocation logging needed for caller attribution? | Bedrock runaway detection and investigator | Attribute through correlated Lambda anomalies. Bedrock action becomes propose-only |
| V4 | Can credit balance or credit usage be read by API (Cost Explorer record types)? | Runway accuracy | User enters starting credits. Spend since creation comes from Cost Explorer |
| V5 | Cost Explorer API request charges and rate limits | Keep calls at 4 per day or fewer | Reconcile once a day |
| V6 | Price List API endpoint, regions, file format, SKU filters for each priced kind (including NAT and public IPv4) | Price table v1 | Static price JSON committed to the repo with a version stamp |
| V7 | Lambda reserved concurrency of 0: behavior for synchronous, asynchronous and event-source invocations. Interaction with provisioned concurrency. Coverage of Lambda's built-in recursion detection today | The Pause action and scenario design | Use Cap (N > 0) instead of 0, or disable triggers |
| V8 | RDS stop limits (auto-start after a maximum stop period, unsupported configurations) | RDS action is P2 | Propose-only |
| V9 | EventBridge Scheduler minimum rate. Cross-region event bus targets and IAM | Multi-region forwarding | Per-region collectors writing to one table |
| V10 | Cedar tooling for TypeScript (WASM package size, cold start, schema validation CLI) | Policy gate | Amazon Verified Permissions (managed Cedar) |
| V11 | Is the Strands TypeScript SDK stable? | Investigator implementation | Bedrock Converse API with tool use directly |
| V12 | How are hackathon or prize credits applied, given the Free plan is ineligible for other promotional credits? Which plan will judges' test accounts use? | Whether a Free-plan account can receive prize credits | Ask organizers on Discord |
| V14 | Are planning docs and scratch spikes allowed before the start? | Compliance | Create the repo at 08:00 IST on day one |
| V16 | CloudWatch GetMetricData and ListMetrics charges and free tier | Guard running cost | Wider scan interval, fewer metrics |

## 3. Brainstorm

### 3.1 Who loses money, and how

- **Free-plan students.** Loss is the account itself. Resources are forgotten while experimenting. Recovery needs a Paid upgrade within 90 days.
- **Hackathon teams.** A four-day build plus a judging period afterwards. Credits must still exist when judges test. Many experiments run in parallel.
- **Solo developers and startups on the Paid plan.** Bill shock beyond credits.
- **Cross-cutting.** Nobody is watching at 3 AM. Alerts are late. When an alert arrives, the person must work out what caused it.

### 3.2 Failure taxonomy

| Class | Meaning | Examples | Best signal | Typical fix | Reversible? |
| --- | --- | --- | --- | --- | --- |
| F, Forgotten | Hourly-billed resource left running | EC2 and GPU instances, NAT gateways, load balancers, RDS, OpenSearch, EKS control planes, SageMaker endpoints, public IPv4 addresses, provisioned concurrency | Creation event, then idle check | Stop it, or propose deletion | Stop: yes. Delete: no |
| R, Runaway usage | Usage-billed explosion | Lambda loops and retry storms, Bedrock token loops, hammered API endpoints, log-ingestion floods | Usage metric rate and growth shape | Pause or cap the caller | Yes |
| E, Egress or exposure | Data movement or public exposure | NAT data processing, large downloads, bots on a public endpoint | Network metrics | Propose-only, or throttle | Mixed |

### 3.3 Signal landscape

| Signal | Latency | Cost | Strength | Weakness |
| --- | --- | --- | --- | --- |
| CloudTrail management events via EventBridge | Minutes \[V2\] | Near zero | Exact moment and creator of a resource | Says nothing about usage |
| CloudWatch metrics | 1 to 5 minutes | Per-metric API charges \[V16\] | Usage rates | No prices, weak attribution |
| Describe and List sweeps | On demand | Mostly free | Ground truth of existence and state | Polling lag |
| Cost Explorer | Up to 24 hours | Per request \[V5\] | Ground truth dollars | Late |
| Budgets and Cost Anomaly Detection | 8 to 24 hours | Free | Native, no setup of your own | Late, coarse |
| Bedrock invocation logs | Near real time | Storage | Caller attribution | Needs setup \[V3\] |

### 3.4 Solution options considered

| Option | Verdict | Reason |
| --- | --- | --- |
| A. Billing-based alerting | Rejected as primary, kept for reconciliation | Too late |
| B. IAM-deny kill switch at a threshold | Rejected | Coarse and late, and it does not stop service-principal-driven loops |
| C. Usage and creation-event detection, service-aware reversible actions, trust ladder | **Chosen** | Fast, safe, explainable |
| D. Pre-deploy cost estimation in CI | Roadmap | Complementary, but does not catch runtime loops |
| E. An LLM that reads your bill | Rejected | Non-deterministic, late data, unsafe |
| F. Hard cap through SCP | Impossible here | Needs Organizations, which breaks the Free plan (F2) |
| G. Auto-nuke sandbox accounts | Rejected | Destructive. Users have data to keep |

### 3.5 Feature brainstorm

| Idea | Verdict |
| --- | --- |
| Runway ring and Free-plan clock | Core |
| Cost badge at resource creation | Core |
| Idle detector | Core |
| Loop and exponential-growth detector | Core |
| Attribution ranking with confidence | Core |
| Evidence-grounded explanation | Core (LLM optional) |
| One-tap approval | Core |
| Autonomy policy proposals | Core (this is the agentic story) |
| Emergency brake | Core, off by default |
| Maintenance windows and planned-work tag | Core |
| Cost-of-the-Guard meter | Core and cheap |
| Telegram or Slack approvals | P2 |
| Weekly savings report | P2 |
| Pre-deploy CI cost gate | Roadmap |
| Multi-account through IAM roles | Roadmap |
| Natural-language "why did I spend $X" | Cut |
| Auto-delete or terminate | Never |

## 4. Critique (red team)

| # | Weakness | Severity | Mitigation | Residual risk |
| --- | --- | --- | --- | --- |
| 1 | Overlaps AWS Budgets Actions and Cost Anomaly Detection | High | Never claim natives cannot act. Differentiate on minutes-vs-hours detection, creation-time pricing, resource-level attribution, service-aware reversible actions, runway. Present the native baseline as modeled | AWS could close the gap. Say so |
| 2 | Perceived as "only for students" | Medium | Pitch as credit and bill-shock safety for any small AWS account. Students are the beachhead | Some judges still discount it |
| 3 | A tool that can change your account is scary | High | Ask mode by default. Per-action least-privilege roles. Reversible actions only. Cedar default deny. Kill switch. Open source with IAM policies printed in the README | Trust takes time |
| 4 | The Guard itself is an attack target or confused deputy | High | Threat model in section 13. Approvals bound to an action hash. Authenticated approval. Tests A04 to A06 | Needs a real review |
| 5 | Estimates can be wrong (list price vs free-tier offsets and credits) | Medium | Daily reconciliation, drift flag, show an uncertainty band | Some drift remains |
| 6 | Detection latency depends on AWS event and metric delivery | Medium | Measure and report it. Fallback sweeps \[V2\] | Variable |
| 7 | Demo incidents are staged and small | Medium | Label scaled thresholds. Run live. Add synthetic traces for statistics | Some judges prefer real incidents |
| 8 | Baseline comparison is modeled, not measured | Medium | Label it "modeled from AWS-documented cadence" | Honest but weaker |
| 9 | Scope explosion across services, detectors and actions | High | P0 vertical slice, cut lines and gates (section 18) | Discipline needed |
| 10 | "Agentic" claim may look decorative | Medium | Real tool-using investigator with a grounding validator, plus an autonomy ladder. Show an ablation with the LLM off | Judges decide |
| 11 | Free-plan service limits could block the stack \[V1\] | High | Verify in week one. Fallback to Paid with a hard Budget | Narrative changes |
| 12 | Onboarding friction (IAM, regions) | Medium | One CDK command, a wizard with defaults, a README | Still a first-run cost |
| 13 | The Guard's own cost | Medium | Tiered scanning, log retention of 7 days or less, show cost in the UI, measure it | Never zero |
| 14 | Prompt injection through resource names and tags | Medium | Treat as untrusted, catalog-only output, Cedar and validator gates, test A06 | Residual model risk |
| 15 | Four days is short for the whole design | High | Solo and team plans, cut lines | Real |
| 16 | Novelty versus existing open-source cost tools | Medium | To my knowledge the combination of creation-time pricing, runway, reversible actions and earned autonomy is uncommon. Do a 30-minute search before claiming novelty | Must verify |

**Kill and pivot criteria**

- If the CloudTrail-to-EventBridge path is unusable at gate G1 and the polling fallback cannot detect creation within 15 minutes, drop the "within minutes at creation" claim and lead with usage detection.
- If Free-plan limits block Bedrock, ship the deterministic investigator as the default and show the LLM as optional.
- If end-to-end is not working at G3, cut every P1 item and finish the P0 slice.

## 5. Positioning and judge Q&A

| Capability | Budgets (with Actions) | Cost Anomaly Detection | Credit Guard |
| --- | --- | --- | --- |
| Data freshness | Up to 3 updates a day | Up to 24 hours | Minutes \[TARGET\] |
| Prices at creation | No | No | Yes |
| Credit runway | No | No | Yes |
| Root cause | No | Contributors by service, account, region, usage type | Resource-level with evidence |
| Actions | IAM policy, SCP, stop EC2 or RDS targets, optional approval | Alerts only | Service-aware reversible catalog, approval, autonomy ladder |
| Undo | IAM and SCP reset next period. Instance actions do not | Not applicable | One click, verified |
| Runs where | AWS-managed | AWS-managed | Your account, open source |

**Likely judge questions**

1. **Why not Budget Actions?** They are coarse and act on data that is up to hours old. They cannot pause one Lambda or explain the cause. We act in minutes, at resource level, with undo, and we show the modeled gap honestly.
2. **What if it stops something important?** Ask mode is the default. Protected tags are refused. Every action is reversible and verified. Cedar denies by default. An emergency brake exists only if you consent at install.
3. **How is it agentic?** The investigator uses tools to gather evidence and recommends from a fixed catalog. The autonomy ladder lets the system earn bounded permissions through a human-approved policy.
4. **Is it only for students?** Students are the beachhead. The same problem hits any small team on a Paid plan.
5. **How does it scale to many accounts?** v1 is per-account by design (Organizations would upgrade a Free-plan account). Multi-account through IAM roles is the roadmap.
6. **Why trust the Guard?** It is open source, least-privilege per action, and every mutation passes a policy gate and an audit chain. Threat model in section 13.
7. **What does it cost to run?** We measure it and show it in the UI. Target: 1% of credits per month or less. \[TARGET\]
8. **Are your numbers real?** Live-scenario numbers are measured and reproducible. Statistical numbers come from seeded synthetic traces. The native baseline is modeled from documented cadence, and we say so.
9. **What if AWS ships this?** Then users win. The open-source policy gate and evaluation harness stay useful.
10. **What did you reuse?** AWS services, Cedar, AWS CDK. Everything else is original and written during the event.

## 6. Product Requirements Document

### 6.1 Problem statement

People running AWS on finite credits cannot see their remaining runway, learn about runaway spend hours too late, and have no safe automated way to stop it without risking their own work. See section 1.

### 6.2 Personas (illustrative)

- **P1, Riya, Free-plan student.** Learning AWS on $100 to $200 of credits. Fears the account closing. Experiments across many services and forgets resources.
- **P2, Dev, hackathon team lead.** Needs credits alive until judging ends. Runs bursty experiments and demos.
- **P3, Kabir, solo developer on the Paid plan.** Credits are gone. Every runaway is a real bill.
- **Primary:** P1 and P2. **Secondary:** P3.

### 6.3 Goals and non-goals

**Goals**

- G1. Cut time-to-detect from hours to minutes.
- G2. Never make things worse (zero wrongful actions).
- G3. Make credit runway visible and trustworthy.
- G4. Install in one command, in under 15 minutes.
- G5. Cost very little to run.
- G6. Make every decision explainable and auditable.

**Non-goals (v1)**

- Enterprise FinOps, rightsizing or savings recommendations.
- Multi-account and Organizations support.
- Terminate or delete actions (propose-only).
- Other clouds.
- Replacing Budgets, or replacing a security tool such as GuardDuty.

### 6.4 Success metrics

| Metric | Target \[TARGET\] |
| --- | --- |
| Median time-to-detect, creation class (live) | 5 minutes or less |
| Median time-to-detect, usage class (live) | 15 minutes or less |
| Notification latency after incident open (p95) | 60 seconds or less |
| Wrongful actions in the safety suite | 0 (hard gate) |
| Rollback success for executed actions | 100% |
| False incidents at default settings (synthetic) | 1 per account-week or less |
| Guard running cost | 1% of credits per month or less |
| Ungrounded claims shown to the user | 0 after validation |
| Install time on a fresh account | 15 minutes or less |

### 6.5 Journeys

- **J1, Install.** Run one command, open the printed URL, sign in, complete the wizard (regions, starting credits, plan type, protect tags, email, mode, brake consent), see the runway ring.
- **J2, Incident.** A resource is created or a metric turns anomalous. An incident opens. An email and the dashboard show cause, projected impact, proposed action and undo. The user taps Approve, signs in, and the action runs. The Guard verifies the burn rate dropped, and the incident closes.
- **J3, Earned autonomy.** After three clean approvals of the same action class, the Guard offers a narrow policy. The user reads the generated Cedar policy and accepts. The next matching incident is handled automatically and reported.
- **J4, Rollback.** From any executed action the user clicks Undo. The Guard restores the stored pre-state and verifies.
- **J5, Planned work.** The user declares a load test window. Matching resources are exempt until it ends.

### 6.6 Functional requirements

| ID | Requirement | Acceptance criteria | Pri |
| --- | --- | --- | --- |
| FR-01 | One-command install | Fresh account to working dashboard in 15 minutes or less. The command prints the URL and bootstrap login | P0 |
| FR-02 | Config wizard | Stores regions, credits, plan type, protect tags, email, mode, brake consent. Defaults are safe (Ask mode, brake off) | P0 |
| FR-03 | Creation-time capture across monitored regions | A RunInstances event becomes an inventory record with estimated dollars per hour in 2 minutes (p50) after event delivery | P0 |
| FR-04 | Price table v1 with 12 or more kinds | Estimates are within 15% of the AWS Pricing Calculator for 10 reference configurations. Each estimate stores a price version | P0 |
| FR-05 | Tiered metric scanning | 5-minute account-level scan. Per-resource drill-down at 1 minute on suspicion | P0 |
| FR-06 | Usage anomaly detection (section 8) | Meets the evaluation gates in section 16 | P0 |
| FR-07 | Idle detection for F-class resources | Flags a resource idle after the configured window, with evidence | P0 |
| FR-08 | Burn, 24-hour projection, runway with uncertainty band, Free-plan clock | Displayed on the overview. Band shown | P0 |
| FR-09 | Daily reconciliation against Cost Explorer | Per-service error ratio stored. Drift above 30% flagged | P1 |
| FR-10 | Incident creation, dedup and severity | One incident per (resource, class) within a 30-minute merge window | P0 |
| FR-11 | Investigator with grounded explanation | Every claim cites an evidence ID. Works with the LLM off | P0 deterministic, P1 LLM |
| FR-12 | Action proposal with dry-run diff, blast radius and rollback plan | Rendered on the incident card before approval | P0 |
| FR-13 | Notifications by email and dashboard | Delivered in 60 seconds or less. Includes impact, action, undo, decline | P0 |
| FR-14 | Authenticated approval | Bound to the action hash. Single use. Expires. Requires sign-in | P0 |
| FR-15 | Idempotent execution with verification | Pre-state saved. Post-state verified. Auto-rollback on failed verification | P0 |
| FR-16 | Manual rollback | Works for every executed action | P0 |
| FR-17 | Maintenance windows and planned-work tag | Matching resources produce no incident | P0 |
| FR-18 | Cedar policy gate on every mutation | Default deny. Test suite A01 to A09 passes | P0 |
| FR-19 | Protect and self-protect rules | Guard resources and protect-tagged resources are never touched | P0 |
| FR-20 | Autonomy proposals | Offered after 3 consecutive approvals with no rollback. Human accepts. Versioned. Revocable | P1 |
| FR-21 | Emergency brake | Only the least destructive reversible action, only with consent, only after the ack timeout | P1 |
| FR-22 | Global pause and dry-run mode | One toggle disables all mutations | P0 |
| FR-23 | Hash-chained audit log with a verifier | Tampering is detected | P0 |
| FR-24 | Scenario simulator and evaluation harness | Runs the section 16 library and exports Markdown and CSV | P0 |
| FR-25 | Dashboard (section 15), mobile responsive | All P0 screens usable at 390 px width | P0 |
| FR-26 | Show the Guard's own running cost | Displayed on the overview | P1 |

### 6.7 Non-functional requirements

| Area | Requirement |
| --- | --- |
| Latency | See 6.4. Detection runs on a 5-minute scan with 1-minute drill-down |
| Availability | Best effort. A heartbeat alarm emails you if the Guard stops |
| Degradation | LLM, pricing API or CloudWatch failures degrade to notify-only or template output, never to unsafe actions |
| Security | No wildcard IAM. One role per action type. Tag-conditioned permissions. No long-lived keys. No secrets in code |
| Privacy | Data stays in the user's account. No telemetry. The LLM sees redacted metadata, inside AWS |
| Cost | 1% of credits per month or less \[TARGET\]. Log retention 7 days or less |
| Operability | Structured logs, metrics through EMF, tracing on workflows, dead-letter queues with alarms |
| Accessibility | Keyboard reachable, contrast AA, no color-only status |
| Maintainability | TypeScript strict, schemas as the single source of truth, tests for every detector and action |

### 6.8 Scope by priority

| Tier | Content |
| --- | --- |
| P0, the vertical slice | EC2 forgotten (creation pricing and idle) and Lambda runaway (usage anomaly), through workflow, approval, execution, verification, audit and a minimal dashboard, plus one evaluation table |
| P1 | Bedrock detection and attribution, NAT and other propose-only watchlist items, runway with reconciliation, LLM investigator, autonomy proposals, emergency brake |
| P2 | RDS stop, API Gateway throttle, CloudWatch Logs flood, Telegram, S3 Object Lock anchoring, extra regions |
| Cut | Auto-delete, natural-language Q&A, multi-account |

### 6.9 Assumptions and dependencies

- The judging and demo accounts allow the services in the stack \[V1\].
- CloudTrail events reach EventBridge within minutes \[V2\].
- The user can run a CDK command with admin rights once at install.

### 6.10 Open questions

1. Solo or a team of how many? The plan in section 18 has both variants.
2. Home region? Default ap-south-1 (Mumbai), plus us-east-1 for global and billing-related signals. \[V3\]
3. Which Bedrock model? Default to an Amazon Nova model for cost and the Amazon audience. \[V3\]
4. License? Default Apache-2.0.
5. Telegram approvals in scope? Default no (P2).
