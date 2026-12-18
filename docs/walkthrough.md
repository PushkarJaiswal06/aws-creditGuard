# What Credit Guard does

**Credit Guard is a cost-response agent that runs inside your AWS account.** It watches what your workloads are doing, investigates unexpected usage, explains what it could cost, and can take an authorized action to contain it. After acting, it checks whether the workload actually recovered.

Imagine opening Credit Guard at the end of a campus winter-fest rehearsal. You want an answer to a practical question: **“Can I leave everything as it is tonight and still run tomorrow’s livestream?”** A forecast tells you whether the money is likely to last. The agent goes further. It identifies the workload putting the livestream at risk, checks whether it still has a job to do, proposes a specific intervention, and follows through.

The **local prototype** demonstrates detection, funding projections and incident previews. This walkthrough describes the intended operator experience. Live detection speed, containment and recovery still need AWS evidence. The [18 December review](planning/team-brief-2026-12-18.md) separates implemented behavior from simulations and outstanding work. [Product goals](product.md) · [Capability register](planning/capabilities.md)

## Walkthrough from the user’s perspective

| Step | What happens |
|---|---|
| **1. Connect your account** | You deploy Credit Guard into your AWS account, select the regions to watch, and configure your funding and protection rules. You mark the livestream as protected and identify the rehearsal resources the agent may manage. Setup starts in dry-run and Ask mode. |
| **2. Something changes** | Rehearsal ends, but a Lambda function that processes rehearsal clips keeps invoking. Credit Guard sees invocation volume and execution duration rise. It opens one incident and records when the signal arrived. |
| **3. The agent investigates** | It checks which function is responsible, what triggers it, whether the work was scheduled, and how fresh the measurements are. If the backstage team extended rehearsal, that changes the decision. If the cause is uncertain, the agent gathers more evidence or asks the owner. |
| **4. You see the decision** | The incident card shows the observed usage, the evidence behind the explanation, and the estimated cost of letting the workload continue. It proposes a specific action, such as capping concurrency on the rehearsal function, and explains that queued clips may take longer to process. |
| **5. Credit Guard acts** | You approve that exact proposal. Immediately before execution, the agent checks that the target, configuration, and protection rules still match. It records the previous concurrency setting, applies the cap, and reads the setting back from AWS. |
| **6. The agent follows up** | Invocation volume falls, but the oldest queued clip keeps getting older. Credit Guard keeps the incident open and tells you why. It checks again when fresh evidence arrives. You can inspect the timeline and request restoration of the previous setting, subject to a check for intervening changes. |

**Step six is what makes this a response agent.** “AWS accepted the command,” “the spending rate fell,” and “the workload recovered” are three different outcomes. Credit Guard is designed to show which ones it has actually verified. [System design notebook](system-design.ipynb)

## How Free and Paid accounts fit

Both account modes use the same detectors, investigator, and action system. **The funding mode changes how Credit Guard explains the stakes.**

| Account | Question the dashboard answers |
|---|---|
| **Free plan** | At the observed rate, when might my eligible credits run out? Does my plan expire sooner? Will I have enough runway for the next live session? |
| **Paid plan** | If this continues, how much could it add to my bill? Where does that put me against my budget for the period? |
| **Paid plan with promotional credits** | Which usage can my grant cover, when does it expire, and how much could I owe out of pocket? |

The dashboard distinguishes **observed usage**, **estimated spend**, and **billed spend**. A drop in invocations is observable. Tomorrow’s avoided cost is an estimate. A later billing record provides another check. Free-plan builders are the first audience because the credit deadline makes the decision urgent. The same incident can matter just as much to a startup paying cash. [Funding design](architecture.md)

## High-level workflow

```mermaid
flowchart LR
    A[Observe AWS activity] --> B[Investigate the change]
    B --> C{Enough evidence?}
    C -->|Need more| D[Read current state or ask owner]
    D --> B
    C -->|Yes| E[Choose response and show impact]
    E --> F{Action authorized?}
    F -->|Protected or declined| G[Record decision and monitor]
    F -->|Approved or covered by policy| H[Recheck state and execute]
    H --> I[Verify configuration, usage and health]
    I -->|Recovered| J[Close with evidence]
    I -->|Still unhealthy| B
```

The agent wakes up when **new evidence arrives, an owner makes a decision, a policy changes, or a verification timer expires**. Resource changes can arrive as events. Usage spikes depend on metric publication and collection intervals. Billing reconciliation happens later. “Real-time” here means the agent responds to operational signals as they become available. Actual end-to-end latency is something the team will measure per detector. [Architecture](architecture.md) · [Verification plan](verification.md)

## Technical architecture

| Component | Proposed design | Responsibility |
|---|---|---|
| **Collection** | EventBridge, EC2 state-change events, CloudTrail management events where configured, scheduled CloudWatch reads | Capture resource lifecycle changes, measure runtime activity, and periodically discover resources or events that were missed. |
| **State and evidence** | Lambda handlers and DynamoDB | Validate incoming records, deduplicate deliveries, and store inventory, timestamps, evidence, incidents, and workflow progress. This lets an investigation resume after a delay or restart. |
| **Cost and funding** | Versioned price catalog, funding adapters, Cost Explorer reconciliation | Translate usage into an estimated burn rate. Account for regional prices, credit eligibility, expiry, and charges that continue after an action. Expose missing coverage. |
| **Investigation** | Deterministic detectors and evidence gathering, with optional Bedrock assistance | Decide what to inspect next, explain why an incident opened, and recommend an action from a known catalog. Each factual claim should point back to evidence. The deterministic path works with the model switched off. |
| **Decision and execution** | Authenticated approvals, Cedar policy evaluation, a durable workflow such as Step Functions, and restricted AWS roles | Bind permission to one target and proposal. Recheck protection and current state, execute once, verify the result, and handle retries or conflicting operator changes. |
| **User experience and audit** | Dashboard, authenticated API, notifications, and an ordered audit history | Give the owner one timeline showing what changed, what the agent learned, who authorized the response, what AWS confirmed, and what still needs attention. |

The most important boundary is between **recommendation and permission**. The investigator can recommend capping a function. The executor derives the AWS operation from a validated proposal and independently checks whether that exact change is allowed. Later, an owner can grant narrow standing permission for recurring incidents. Each execution still goes through policy and current-state checks. [Action safety](action-safety.md)

For the first demonstration, I’d show **the same usage spike twice**. During the protected livestream, the agent investigates and preserves the workload. After rehearsal, it identifies the runaway function, obtains authorization, contains it, and verifies recovery. That pairing shows what the product understands, what it can do, and why an owner could trust it with a real account.
