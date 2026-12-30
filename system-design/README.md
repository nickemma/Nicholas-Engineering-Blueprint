# System design

System-design interviews decide the level you're hired at. This track prepares you for them in the areas this program leads to: **cloud and infrastructure, distributed systems, platform, ML system design, AI infrastructure, security and data infrastructure**, plus the classic warm-ups. Every design links back to code you built in the lessons, so you can say "I've built this part" rather than "I've read about it".

Start in Core 03, with one session a week. Take 20 minutes for [Your first system design](classic/first-design.md). It walks one request, one race, and one change in load. Use the [20 building blocks](fundamentals/README.md#20-system-design-building-blocks) to look up the decisions that come up as your design grows.

## What the interviewer is judging

Interviewers score four dimensions. Know what each looks like at each level:

| Dimension | Weak | Mid | Strong |
|---|---|---|---|
| **Problem navigation** | Starts drawing boxes straight away; never finds the hard part | Gathers requirements but treats them all as equally important | Turns a vague prompt into numbered requirements with numbers, then **names the crux** and spends the interview on it |
| **Solution design** | A generic diagram that would fit any problem | A sensible design, but the hard part is hand-waved | Every component exists because a requirement needs it; the crux gets a concrete mechanism |
| **Technical excellence** | Buzzwords ("add Kafka, add a cache") with no reason | Correct choices, shallow trade-offs | Numbers, failure modes and trade-offs: what breaks, what it costs, what you'd pick instead and when |
| **Communication and collaboration** | A monologue, or silence; defensive when challenged | Clear, but doesn't check in | Says the plan out loud, checks in at milestones, treats hints as collaboration, adapts |

## The crux-first rule

> They spent all their time on the User table, never touching the most important part.

This is the most common way strong engineers fail design interviews. Every problem has one or two parts that make it **hard**:

- the fan-out in a news feed;
- the consistency of a distributed lock;
- the hot keys in a cache;
- the latency budget of a model-serving path.

The users table, the login flow and the CRUD endpoints are almost never the hard part.

**The rule:**

1. Within the first 8–10 minutes, say out loud: *"The hard part of this problem is X, because Y. I'd like to spend most of our time there. Does that match what you want to explore?"*
2. Spend **no more than 3 minutes** on core entities and CRUD APIs. List them, don't design them.
3. Your first deep dive is the crux. Everything else comes after.

Every design in this folder starts with a **"The crux"** section, written before anything else.

## The 45-minute script

| Minutes | Do | Checkpoint to say out loud |
|---|---|---|
| 0–5 | **Requirements.** Functional (3–5 numbered features). Non-functional, with numbers: users, requests per second, data size, latency, availability, consistency. What's out of scope | "Here's what I'll design and what I'm leaving out. Anything you'd change?" |
| 5–8 | **Estimates**, only the ones that change a decision: read/write ratio, storage per year, peak requests per second | "This tells me reads dominate, so..." |
| 8–10 | **Name the crux** | "The hard part is X. I'll focus there." |
| 10–13 | **API and core entities.** A list, not a design | — |
| 13–23 | **High-level design** aimed at the crux. Draw the request path end to end | "Here's the end-to-end flow. Before I go deeper, any questions?" |
| 23–38 | **Deep dives**, crux first: data model and partitioning, consistency, the hot path, failure handling | "I see two options here. A gives..., B gives... I'd pick A because..." |
| 38–45 | **Trade-offs and failures.** What breaks first at 10× load? What happens when a node or region dies? What would you build next? | "If I had more time, I'd..." |

**ML system design follows a different shape.** Spend the first 10 minutes on framing:

1. the business goal and the ML objective (and how they differ);
2. the success metrics, offline and online;
3. the data and labels.

The deep dives then cover features, the model (baseline first), evaluation, serving, monitoring and feedback loops. Use [_template-ml.md](_template-ml.md) and the [ML design fundamentals](ml-system-design/fundamentals.md).

## Tracks

Use the [fundamentals](fundamentals/README.md) during your weekly practice, then work through the designs for your track.

Each track has **at least one worked reference design**: a full write-up, crux first, to show what a strong answer looks like. The rest are **practice prompts**, each with requirements, a hidden crux, and a hidden checklist of what a strong answer covers. There are no full answers for them, on purpose: write your own, then score it.

| Track | Prepares you for | Worked design | Practice prompts | Built in |
|---|---|---|---|---|
| [Fundamentals](fundamentals/README.md) | Every track | — | Estimation; latency numbers; load balancing; caching; queues; replication; partitioning; consistency; consensus; rate limiting; idempotency; storage; observability | Foundations and the core |
| [Cloud and infrastructure](cloud-infra/README.md) | Cloud, infrastructure, DevOps, SRE | [Metrics and alerting](cloud-infra/metrics-alerting.md), [Programmable edge proxy](cloud-infra/programmable-edge-proxy.md) | Multi-region web service; object storage (like S3); DNS; CI/CD | Core 08; Kubernetes and delivery; AWS and Terraform |
| [Distributed systems](distributed-systems/README.md) | Distributed systems, storage, SRE | [Key-value store](distributed-systems/key-value-store.md) | Lock service; Kafka-style log; job scheduler; unique IDs; distributed cache; rate limiter | Cores 01, 03 and 07; Consensus in depth |
| [Platform](platform/README.md) | Platform, developer infrastructure, DevOps | [Deployment orchestrator](platform/deployment-orchestrator.md) | Internal developer platform; feature flags; configuration management; multi-tenant Kubernetes; service mesh control plane | Kubernetes and delivery |
| [ML system design](ml-system-design/README.md) | Applied ML, ML engineer | [Fraud detection](ml-system-design/fraud-detection.md), [Recommendations](ml-system-design/recommendation.md), [Search ranking](ml-system-design/search-ranking.md), [Harmful content](ml-system-design/harmful-content.md), [Support assistant (RAG)](ml-system-design/rag-support-assistant.md) | Ads click-through; feed ranking; search suggestions as you type; delivery time estimates; people you may know | ML for infrastructure; Securing the AI layer |
| [AI infrastructure](ai-infrastructure/README.md) | AI infrastructure, inference, ML platform, MLOps | [LLM inference gateway](ai-infrastructure/llm-inference-gateway.md) | GPU cluster scheduler; distributed training platform; model-serving platform; feature store; RAG and vector search; model monitoring | The AI infrastructure track |
| [Security](security/README.md) | Infrastructure security, platform, SRE | [Authorization service](security/authorization-service.md) | Secrets distribution; tamper-evident audit log; certificates for a fleet; tenant isolation; API abuse protection | Core 08; Tenancy and abuse control |
| [Data infrastructure](data-infrastructure/README.md) | Data infrastructure, data platform | [Event pipeline](data-infrastructure/event-pipeline.md) | Stream processor; change data capture; data lake with compaction; time-series database; batch orchestration | Event streams; Postgres in depth; ML for infrastructure |
| [Classic warm-ups](classic/README.md) | Generalist loops | [URL shortener](classic/url-shortener.md) | Chat; news feed; ride matching; ticket booking | Cores 01 and 03; Caching |

That's 14 fundamentals pages plus the [ML design fundamentals](ml-system-design/fundamentals.md), 13 worked designs and 40 practice prompts.

## Folder layout

~~~text
system-design/
  README.md               this page: rubric, crux rule, script, tracks
  _template.md            the design template for every non-ML track
  _template-ml.md         the ML design template
  scorecard.md            self-scoring after each practice session
  fundamentals/           one short page per building block
  cloud-infra/            README.md (the prompts) + worked designs
  distributed-systems/
  platform/
  ml-system-design/
  ai-infrastructure/
  security/
  data-infrastructure/
  classic/
~~~

Keep your own write-ups in your own repository, one file per design, from the templates.

## How to practise

For single decisions instead of whole designs, take the [15-minute trade-off drills](../interviews/design-drills.md).

Use the [timed interview rehearsal](interview-rehearsal.md) if your interviews are close and you need to practise decisions under pressure.

1. **Pick a design for your track.** Do the worked one first, without reading it. Set a 45-minute timer. Talk out loud. Draw in [Excalidraw](https://excalidraw.com/) or on paper.
2. **Write it up** with the template **after** the timer.
3. **Score yourself** with [scorecard.md](scorecard.md). Note the single biggest thing to improve.
4. **Then compare.** For the worked design, read the reference and write down what you missed. For a practice prompt, open its checklist and mark what you covered.
5. **Every fourth session, do a mock with a person.** Ask them to push on your crux.
