# Careers: where the Blueprint can take you

This page shows the experience you'll have when you finish, the roles it prepares you for, the companies hiring for them in Canada and the USA, and how to search and prepare. The job-search routine is optional: use it, adapt it, or skip it.

Links were checked on 2026-10-29. Careers pages move, so if one breaks, search the company's name plus "careers".

## 1. The experience you'll have

Finishing the Blueprint doesn't equal years in production, but it gives you real, checkable evidence. Everyone who finishes the core has:

- a Go control plane and a Rust data plane talking over a wire protocol you designed, with flame graphs showing where the time goes;
- your own Raft, surviving crashes and network partitions under an automated test;
- PostgreSQL and Docker used properly: migrations, pooling, transactions, contract tests;
- Rust beyond the basics: `unsafe`, FFI to C, atomics, a hand-written async executor, all checked with Miri, sanitizers and fuzzing;
- a threat model, mTLS with your own certificate authority, a runbook, a postmortem and an architecture decision record (ADR);
- a gate passed at the end of every module: proof that the system survives failure, not just that it runs.

Each track then adds a shipped system, published with reproducible benchmarks, before-and-after flame graphs, and a design doc:

| Track | What you ship | What you can then talk about in depth |
|---|---|---|
| AI infrastructure | An OpenAI-compatible inference gateway | Model serving, KV caches, batching, time to first token, GPU memory, distributed training, MLOps, multi-tenant token budgets, securing AI agents |
| ML systems | Your own LLM inference engine, served in OpenAI's format | GPU kernels in CUDA and Triton, attention, model compilers, all-reduce, checkpoints, paged KV caches, continuous batching, quantisation, profiling |
| Data infrastructure and engineering | A small data platform: a pipeline, a file format, a query engine and tables on object storage, on several workers | SQL and dimensional tables, late events and backfills, dbt, Airflow, columnar formats, query plans, vectorised execution, shuffles and skew, Iceberg, data quality, cost |
| Storage engines | A distributed key-value store on your own LSM-tree engine | Write-ahead logs, compaction, MVCC, isolation levels, replication, sharding, crash recovery, linearizability |
| Cloud and network | A programmable edge proxy with its own control plane | L4/L7 proxying, HTTP/2 and HTTP/3, congestion control, Kubernetes, Terraform on AWS, mTLS rotation, eBPF |
| Defensive security engineering | A runtime security agent: a guard in the kernel, and a control plane that isn't trusted | Threat models, fuzzing and triage, workload identity, policy engines, passkeys, privileged access management (emergency access that two people sign and that ends by itself), eBPF sensors, detection rules, incident reports, signed builds, agent security, model checking |

## 2. Roles to target

Search for each of these titles. The **level** to aim for depends on you:
- If you're new to the field, aim for junior, new-grad or "Engineer I" roles.
- If you already work as a developer, aim for mid-level.
- Senior titles expect systems you've owned in production. The Blueprint's ownership levels show what that means and how to start building it at work.

| Family | Titles to search | Best prepared by |
|---|---|---|
| Backend | Backend Software Engineer; Software Engineer, Backend | The core (Go services, Docker, PostgreSQL) with the [help desk](2-core/deep-dives/a-help-desk/README.md); the storage track |
| Platform | Platform Engineer; Developer Infrastructure / Developer Productivity Engineer | [A route of its own](#platform-engineer), or the cloud and network track |
| Infrastructure and cloud | Infrastructure Engineer; Cloud Infrastructure Engineer; Cloud Engineer; Compute Infrastructure Engineer | Cloud and network track (Kubernetes, AWS and Terraform) |
| Reliability | Site Reliability Engineer; Production Engineer | [A route of its own](#site-reliability-engineer), or any track |
| Distributed systems | Distributed Systems Engineer; Systems Software Engineer | The core (Raft, Rust for systems); the storage track |
| Storage and databases | Storage Engineer; Database Engineer; Data Infrastructure Engineer | Storage track; event streams |
| ML infrastructure | ML Infrastructure Engineer; ML Platform Engineer; MLOps Engineer | AI infrastructure track (ML for infrastructure, serving) |
| AI infrastructure | AI Infrastructure Engineer; Inference Engineer; LLM Serving Engineer; GPU Platform Engineer; AI Systems Engineer | AI infrastructure track |
| ML systems and GPU performance | ML Systems Engineer; GPU Performance Engineer; ML Compiler Engineer; Distributed Training Engineer; Inference Engineer | ML systems track |
| Data engineering | Data Engineer; Analytics Engineer; Data Platform Engineer | Data infrastructure track, part 01; event streams |
| Data infrastructure and query engines | Data Infrastructure Engineer; Database Engineer (query engines); Software Engineer, Data | Data infrastructure track |
| Networking | Network Software Engineer; Edge Engineer | Cloud and network track |
| Security | Security Engineer; Infrastructure or Cloud Security Engineer; Application Security Engineer; Product Security Engineer; Detection and Response Engineer | Security track |
| AI security | AI Security Engineer; Security Engineer, AI or ML | Security track, part 05; AI infrastructure track (securing the AI layer) |
| High assurance | Software Engineer in defence, aerospace, rail, medical devices or energy; Formal Methods Engineer | Security track, part 06 and the guard capstone; the core's Rust modules |
| DevOps | DevOps Engineer | Cloud and network track. Prefer roles that build systems over ticket-driven operations |

### You're changing specialty, not starting over

If you already work as a developer, the Blueprint adds a specialty to your experience. It doesn't reset it. You've shipped code that people pay for, repaired it at a bad moment, reviewed other people's work, and said no to a deadline. No course teaches that, and a new graduate doesn't have it.

So don't apply as a beginner:

- **Look for the bridge.** The easiest first step isn't "Distributed Systems Engineer". It's a backend role on a team that builds systems: the team behind the storage, the deployments, the queues or the API gateway. Your experience gets you in, and your projects show why you want to be there.
- **Look inside your own company first.** Somebody there owns the database, the clusters or the slow service. Ask for one of their problems. A flame graph of your company's own service is worth more than any project here, and nobody has to believe a CV.
- **Aim at the level you have.** Apply for mid-level if you've worked at that level, and let them say no. If the only offer is a step down, decide with open eyes: what do you learn there, and how long until you're back?
- **Be exact about what's new.** "Six years of backend work in production, and a year of building storage systems on my own" is strong and true. "Seven years of systems engineering" isn't, and the second question will show it.

### How to choose a direction

You don't have to know it before you start. The core is the same for everybody, so you have until core 08. Then don't choose by the title or by the salary, but by the work:

1. **Read ten job advertisements** for each field you're curious about. Don't apply yet. Write down which tools and problems come up in most of them, and which of those you'd like to be asked about for an hour. Ten for each field also shows whether there *are* ten where you can work.
2. **Look at a normal week,** and not at the best day:

   | Field | Much of the week is |
   |---|---|
   | Storage and databases | Finding out why something is slow or wrong *sometimes*. Long tests, crash recovery, small careful changes |
   | Cloud and network | Traffic, configuration, upgrades that mustn't be noticed, and incidents that start somewhere else |
   | AI infrastructure | Getting models served and trained within a budget: GPUs, queues, failed jobs, and tools that change every month |
   | ML systems | Measuring, changing one kernel or one memory layout, and measuring again. Much maths, few users |
   | Data infrastructure | Pipelines that others depend on in the morning, late or wrong data, and the cost of a query |
   | Security | Reading other people's code and designs, saying what can go wrong, and helping them to repair it |

   Ask somebody who does the work what they did last Tuesday. That's a better question than whether they like it.
3. **Try one lesson** from each of your last two candidates, for example the first one with code. Notice which one you went on with after the time was up.
4. **Pick one, and stay for its whole length.** One finished capstone that you can defend in every detail beats three beginnings. You can change later: the tracks share units, and most of what you've learned moves with you.

### Application, platform or infrastructure?

Job titles are a mess: the same words mean different work in different companies. It helps to ask what somebody is woken up for.

| | You build | Your users are | You're woken up because | Interviews ask about |
|---|---|---|---|---|
| **Application** | What a customer sees and uses: accounts, orders, tickets, a search | Customers | An order is lost, or somebody sees what isn't theirs | Coding, APIs, a data model, SQL, and how you'd design a product |
| **Platform** | What other teams ship with: pipelines, templates, clusters | Engineers in your company | Nobody can deploy | Kubernetes, delivery, permissions, and how you bring people to use it |
| **Infrastructure** | What everything runs on: databases, networks, storage, schedulers, GPUs | Programs | A disk is full, a leader is gone, the p99 has doubled | Operating systems, networks, distributed systems, and a design at scale |

Most jobs are in the first row. The Blueprint prepares you above all for the third one, and for the second. But the rows need each other. An infrastructure engineer who has never written an application builds things that nobody wants to use. And an application engineer who knows what a lock, an index and a retry do underneath is rare, and is asked first when something is slow.

- **You want to build applications.** Do the core, with [the help desk](2-core/deep-dives/a-help-desk/README.md) after part 03. After that you need something that the Blueprint doesn't teach: a frontend framework like React, if the job wants full stack, and a product of your own that real people use.
- **You want infrastructure, and have never built an application.** The help desk takes two weeks, and lesson 07 alone will change how you talk to your users.
- **You don't know yet.** Do it after core 03, and look at which part you'd have liked to do longer: the page, or what the database did.

**In a job advertisement,** look past the title. "You'll own features end to end" is application work. "You'll help our engineers move faster" is platform. "You'll own the reliability, latency or cost of…" is infrastructure. "Backend engineer" can be any of the three, so ask who the users are.

### Two routes without a track of their own

Site reliability and platform engineering have no track here, because the Blueprint teaches most of both already. What's missing isn't material but an order. These are two. Each takes a beginner about 55 to 57 weeks without a capstone, and 8 fewer with the test-out.

#### Site reliability engineer

You keep a service running that others have built, and you change it so that it needs you less. In interviews, expect Linux and networking in depth, a broken system to repair while somebody watches, and coding.

1. **The core** (35 weeks). For this work, [Linux, networking and profiling](2-core/06-linux-networking-and-profiling/README.md) and [Shipping safely](2-core/08-shipping-safely/README.md) are the heart of it. Do all of their exercises.
2. **[Kubernetes and delivery](3-tracks/shared-units/kubernetes-and-delivery/README.md)** (6 weeks), with these deep dives: [throttling, memory kills and preemption](3-tracks/shared-units/kubernetes-and-delivery/deep-dives/requests-limits-and-priority.md), [recovering Consul and PostgreSQL](3-tracks/shared-units/kubernetes-and-delivery/deep-dives/stateful-recovery.md) and [Let the cluster follow Git](3-tracks/shared-units/kubernetes-and-delivery/deep-dives/let-the-cluster-follow-git.md).
3. **[Messaging and resilience](3-tracks/shared-units/messaging-and-resilience/README.md)** (2 weeks) and **[AWS and Terraform](3-tracks/shared-units/aws-and-terraform/README.md)** (2 weeks).
4. **Practice for the night:** the [triage lab](ownership/triage-lab.md), the [tabletop](ownership/README.md), and two guides from the maths: [queueing](math/01-queueing/README.md) and [capacity planning](math/04-capacity-planning/README.md).
5. **If you want a capstone,** take the [container orchestrator](3-tracks/cloud-and-network/06-capstone-container-orchestrator/README.md) and the part before it (7.5 weeks more). It loses nodes on purpose, and has to keep its promises.

**Show an employer:** the postmortem of your game day, the triage note with what you did *not* repair and why, the cluster that you lost and restored, with its RPO and RTO, and a flame graph before and after. Most applicants say "I know Prometheus". You can say what your alert missed.

#### Platform engineer

Other engineers are your customers. You build what they ship with, and you're good at it when they stop asking you. In interviews, expect Kubernetes in depth, a design for many teams, and the question of how you'd bring people to use it.

1. **The core** (35 weeks). For this work, [Go](2-core/01-go-runtime-and-reliable-services/README.md) matters most, because most of the tools are written in it.
2. **[Kubernetes and delivery](3-tracks/shared-units/kubernetes-and-delivery/README.md)** (6 weeks), with these deep dives: [Let the cluster follow Git](3-tracks/shared-units/kubernetes-and-delivery/deep-dives/let-the-cluster-follow-git.md), [Let other teams ship by themselves](3-tracks/shared-units/kubernetes-and-delivery/deep-dives/let-other-teams-ship.md) and [an operator with Kubebuilder](3-tracks/shared-units/kubernetes-and-delivery/deep-dives/report-operator.md).
3. **[AWS and Terraform](3-tracks/shared-units/aws-and-terraform/README.md)** (2 weeks) and **[Tenancy and abuse control](3-tracks/shared-units/tenancy-and-abuse-control/README.md)** (4 weeks): many teams on one platform are tenants, too.
4. **Design practice:** the [platform designs](system-design/platform/README.md), above all the internal developer platform and multi-tenant Kubernetes.
5. **If you want a capstone,** the same [container orchestrator](3-tracks/cloud-and-network/06-capstone-container-orchestrator/README.md) shows what's under Kubernetes. If your company builds a lot from other people's software, [Supply chain and AI security](3-tracks/security/05-supply-chain-and-ai-security/README.md) fits, too.

**Show an employer:** a new team that ships with one line, and the bad template that stopped after two teams instead of thirty. Then your answer to "Flux or Argo CD?", with what you've tried yourself. And one thing that you left out of the platform, and why.

## 3. Where: Canada and the USA

- Search both countries, and remote roles in each.
- **Check work authorisation first.** For every posting, note whether the role sponsors a visa or work permit, or needs existing authorisation. Many "remote" roles are remote within one country only, so read the location line before tailoring anything.
- Both countries have public wage data by occupation: Canada's [Job Bank](https://www.jobbank.gc.ca/) and the US [Bureau of Labor Statistics](https://www.bls.gov/ooh/).

### Defence and government roles

The security track, Rust and distributed systems lead to these roles, too: secure gateways, communication, embedded and high-assurance software. Before you prepare for one, check whether you can be hired for it.

- **USA, cleared work:** a clearance [requires US citizenship](https://www.rand.org/pubs/research_reports/RRA3461-2.html), by birth or naturalisation. You can't apply for one alone: an employer or an agency has to sponsor you.
- **USA, export-controlled work:** many postings ask for a "US person". By [the rule's definition](https://www.law.cornell.edu/cfr/text/22/120.62) that covers more than citizens: permanent residents and some protected people, such as refugees, count as well.
- **Canada:** the employer [asks for your screening](https://www.canada.ca/en/public-services-procurement/services/industrial-security/security-requirements-contracting/personnel-security-screening/overview.html), and how deep it goes depends on the contract. Read what the posting asks for, and ask the recruiter who's eligible.
- **Elsewhere,** the rules differ from country to country and change. Look them up at the source, and don't rely on a forum.

If you can't or don't want to work there, the same skills are wanted in aerospace, cars, rail, energy, medical devices, banks and anything else that must not fail quietly.

## 4. Target companies

Don't apply to "the company". On each careers page, filter by location, then search for: `infrastructure`, `platform`, `reliability`, `SRE`, `distributed systems`, `storage`, `networking`, `production engineering`, `inference`, `GPU`, `ML platform`. Read the team's engineering writing before applying, and name something specific from it in your cover note.

Locations below are the main engineering hubs; offices change, so filter on each careers page.

### Large engineering organisations

| Company | Canada | USA | Careers | Engineering writing | Look for | Tracks |
|---|---|---|---|---|---|---|
| Amazon / AWS | Vancouver, Toronto | Seattle and others | [amazon.jobs](https://www.amazon.jobs/en/), [AWS careers](https://aws.amazon.com/careers/) | [Amazon Science](https://www.amazon.science/) | AWS service teams: storage, databases, compute, networking | All |
| Microsoft | Vancouver | Redmond and others | [careers.microsoft.com](https://careers.microsoft.com/) | [Microsoft dev blogs](https://devblogs.microsoft.com/) | Azure infrastructure and platform | All |
| Google | Waterloo, Toronto, Montréal | Mountain View, New York, Seattle and others | [Google careers](https://www.google.com/about/careers/applications/) | [Google Research](https://research.google/), [Google Cloud blog](https://cloud.google.com/blog) | SRE, Google Cloud, infrastructure | All |
| Shopify | Remote across Canada | Filter by location | [shopify.com/careers](https://www.shopify.com/careers) | [Shopify Engineering](https://shopify.engineering/) | Infrastructure, production engineering, data platform | Cloud, storage |
| Cloudflare | Filter by location | San Francisco, Austin and others | [cloudflare.com/careers](https://www.cloudflare.com/careers/) | [Cloudflare blog](https://blog.cloudflare.com/) | Edge, networking, storage, systems | Cloud, storage |
| Datadog | Filter by location | New York (HQ), Boston and others | [careers.datadoghq.com](https://careers.datadoghq.com/) | [Datadog engineering blog](https://www.datadoghq.com/blog/engineering/) | Distributed storage, ingestion, reliability | Storage, cloud |
| IBM | Markham and others | Many | [ibm.com/careers](https://www.ibm.com/careers) | [IBM Research](https://research.ibm.com/) | Cloud, storage, systems software | Storage, cloud |
| Oracle | Filter by location | Seattle, Austin and others | [oracle.com/careers](https://www.oracle.com/careers/) | — | Oracle Cloud Infrastructure (OCI) | Cloud, storage |

### Infrastructure-heavy product companies

| Company | Canada | USA | Careers | Engineering writing | Look for | Tracks |
|---|---|---|---|---|---|---|
| 1Password | Toronto | Filter by location | [1password.com/careers](https://1password.com/careers) | [1Password blog](https://1password.com/blog) | Infrastructure, security engineering, platform | Cloud |
| Wealthsimple | Toronto | — | [wealthsimple.com/careers](https://www.wealthsimple.com/en-ca/careers) | [Wealthsimple magazine](https://www.wealthsimple.com/en-ca/magazine) | Platform, infrastructure, reliability in fintech | Cloud, storage |
| Klaviyo | — | Boston (HQ) | [klaviyo.com/careers](https://www.klaviyo.com/careers) | [klaviyo.tech](https://klaviyo.tech/) | Infrastructure and data platform | Storage, cloud |

### AI infrastructure companies

| Company | Canada | USA | Careers | Engineering writing | Look for |
|---|---|---|---|---|---|
| Cohere | Toronto | Filter by location | [cohere.com/careers](https://cohere.com/careers) | [Cohere research](https://cohere.com/research) | ML infrastructure, inference, training platform |
| Waabi | Toronto | Filter by location | [waabi.ai/careers](https://waabi.ai/careers/) | [Waabi research](https://waabi.ai/research/) | Infrastructure for simulation and ML, data platform |
| Tenstorrent | Toronto | Filter by location | [tenstorrent.com/careers](https://tenstorrent.com/careers) | — | AI accelerators: compilers, runtime, ML systems software |
| NVIDIA | Toronto | Santa Clara and others | [nvidia.com/careers](https://www.nvidia.com/en-us/about-nvidia/careers/) | [NVIDIA technical blog](https://developer.nvidia.com/blog/) | Inference software, GPU cloud and cluster infrastructure, Kubernetes for GPUs |
| AMD | Markham | Santa Clara, Austin and others | [careers.amd.com](https://careers.amd.com/) | [ROCm blogs](https://rocm.blogs.amd.com/) | ROCm software, AI inference and training infrastructure |
| CoreWeave | — | Filter by location | [coreweave.com/careers](https://www.coreweave.com/careers) | [CoreWeave blog](https://www.coreweave.com/blog) | GPU cloud: Kubernetes, scheduling, storage, networking |
| Anyscale | — | San Francisco | [anyscale.com/careers](https://www.anyscale.com/careers) | [Anyscale blog](https://www.anyscale.com/blog) | Ray: distributed compute, serving, cluster infrastructure |
| Together AI | — | San Francisco | [together.ai/careers](https://www.together.ai/careers) | [Together AI blog](https://www.together.ai/blog) | Inference platform, GPU clusters, training infrastructure |
| Modal | — | New York | [modal.com/careers](https://modal.com/careers) | [Modal blog](https://modal.com/blog) | Serverless GPU infrastructure: scheduling, containers, storage |
| Baseten | — | San Francisco | [baseten.co/careers](https://www.baseten.co/careers/) | [Baseten blog](https://www.baseten.co/blog/) | Model serving and inference performance |

### Startups and mid-size companies

Don't keep a fixed list. Look each month on Wellfound, Work at a Startup and Hacker News (section 5). Use one test: does the startup have an infrastructure problem worth having? Being the only backend engineer gives breadth, but nobody to learn infrastructure from.

## 5. Job boards

| Board | Country | Use it for |
|---|---|---|
| [LinkedIn Jobs](https://www.linkedin.com/jobs/) | Both | Everything. Set alerts for the titles in section 2, in your country, plus remote |
| [Indeed Canada](https://ca.indeed.com/) | Canada | Canadian roles not on LinkedIn |
| [Indeed](https://www.indeed.com/) | USA | US roles not on LinkedIn |
| [Job Bank](https://www.jobbank.gc.ca/) | Canada | The Government of Canada's board, with wage data by occupation |
| [DevJobsScanner, Canada](https://www.devjobsscanner.com/developer-jobs-in-canada/) | Canada | An aggregator of developer roles across Canadian sources |
| [Built In](https://builtin.com/jobs) | USA | Tech roles by US city and hub |
| [Wellfound](https://wellfound.com/) | Both | Startups, with salary and equity on most listings |
| [Work at a Startup](https://www.workatastartup.com/) | Both | Y Combinator companies; many hire remotely |
| [Hacker News "Who is hiring?"](https://news.ycombinator.com/submitted?id=whoishiring) | Both | A monthly thread, posted on the first weekday. Search it for your country, `remote`, `infrastructure` |
| [We Work Remotely](https://weworkremotely.com/) | Both | Remote roles |

## 6. Your CV, and applying week by week (optional)

### Your CV

- **The systems project comes first,** before the web shop and the to-do list. Whoever reads it decides in seconds what you are.
- **Your paid work stays easy to find.** Company, title and years at a glance, on the first page. Projects explain your direction, and paid work shows that people have relied on you. If a job had any systems work in it, say that first: a slow query you repaired, a migration, an incident.
- **One line for each project, with a number that you measured:** what you built, what you did to it, what came out. For example: "Go service with my own Raft. No acknowledged write lost while its leader was killed *N* times, in a lab", with your own *N*.
- **Say where a number comes from.** "In a lab", "on one laptop", "with 8 clients". It doesn't make the line weaker. It tells an engineer that you know the difference, and it saves you from a question that you couldn't answer.
- **No numbers that you haven't measured.** Not "improved performance by 40%", if you don't know 40% of what. If you left a job without numbers, describe the change and the reason instead.
- **Open source, if you have it:** one line that says what you found and links to the thread. A confirmed cause counts, also without a merge. [Contribute to open source](ownership/contribute-to-open-source.md) shows the way there.
- **Only what you can talk about for ten minutes.** Everything on the page is an invitation to ask.

### Week by week

A routine that works. Use it, change it, or skip it.

- **Each week:** five to eight tailored applications, not thirty generic ones. Aim to reach one or two of them through a referral or a direct message to someone on the team.
- **Tailor with evidence:** for each requirement in the posting, write one line: "I didn't know X; I closed it in module N by doing Y; here's the evidence: Z". Link the exact gate run or benchmark, not your repository's front page. [Let CI rerun your gate](ownership/rerun-your-gate.md) shows how to get a run you can link to, and how to say what it proves and what it doesn't.
- **Lead with the right project:** your track's capstone first for roles in that domain; the core's Raft and Rust work for distributed-systems roles; your postmortem and SLO work for reliability roles.
- **Keep a private tracker:** a spreadsheet, not a public file.

| Company | Role | Link | Location / work authorisation | Applied | Referral | Stage | Next step, date |
|---|---|---|---|---|---|---|---|

## 7. Interview preparation

The loop has five parts, each prepared in a different place. [Interview practice](interviews/README.md) puts them together, draws the questions for you, and has a whole interview day to try.

| Part | Prepare with |
|---|---|
| Coding, algorithms | [dsa/](dsa/README.md): the pattern guides, worked problems and practice sets |
| Coding, practical | [interviews/coding/](interviews/coding/README.md): build a limiter, a pool, a cache or a log reader in 45 to 60 minutes, with a checker |
| System design | [system-design/](system-design/README.md): the fundamentals first, then the designs for your track |
| Domain deep dive | Your track and its capstone. Be able to rebuild any part of it on a whiteboard |
| Behavioural | Your postmortems, ADRs and gate failures, told as stories: what broke, how you found it, what you changed. [How to prepare them](interviews/behavioural.md) |

For upcoming interviews, use the [timed interview rehearsal](system-design/interview-rehearsal.md) to practise decisions, tradeoffs, and failure reasoning across DSA, design, and maths.

### Coding: enough to pass the screen

You don't need to be a competitive programmer. In [dsa/](dsa/README.md) order, cover:
- arrays and hashing, two pointers, sliding window, stack, binary search;
- linked lists, trees, heaps, graphs;
- 1D dynamic programming.

Then the design problems (an LRU cache, a rate limiter, consistent hashing). Strings come up across all of them.

### Where each interview topic is built

| Topic | Built in |
|---|---|
| HTTP, APIs, validation, concurrency, contexts, graceful shutdown | Core: Go runtime and reliable services |
| Load testing, percentiles, measuring honestly | Core: Python runtime and honest measurement |
| SQL, PostgreSQL, transactions, pooling, Docker | Core: Docker and Postgres |
| Memory, ownership, `unsafe`, atomics, async internals | Core: Rust foundations; Rust for systems |
| Linux internals, TCP, profiling with `perf`, flame graphs and eBPF | Core: Linux, networking and profiling |
| Replication, consensus, leader election, leases, consistent hashing | Core: distributed-systems fundamentals |
| Containers, TLS and mTLS, threat models, SLOs, incident response | Core: shipping safely |
| Queues, retries, dead letters, circuit breakers | Shared unit: messaging and resilience |
| Kafka, the outbox, Redis caching | Shared units: event streams; caching |
| Kubernetes, CI/CD, Helm; Terraform on AWS | Shared units: Kubernetes and delivery; AWS and Terraform |
| Authentication, authorisation, tenant isolation, rate limiting | Shared unit: tenancy and abuse control |
| Isolation levels, storage engines, MVCC, sharding, linearizability | Storage engines track |
| Congestion control, HTTP/3, CDNs, proxies, eBPF/XDP | Cloud and network track |
| Model serving, KV caches, batching, GPU memory, distributed training, agent security | AI infrastructure track |
| GPU kernels, model compilers, collective operations, paged KV caches, quantisation, speculative decoding | ML systems track |
| SQL, data modelling, pipelines, columnar formats, query execution, shuffles, table formats | Data infrastructure track |
| Threat modelling, secure code review, authentication, detection, incident response, supply chain | Security track |
| Queueing theory, tail latency, capacity planning | [math/](math/README.md) |

"Design a system for 10 million requests a second" is a system-design question: estimate first, find the crux, then partition, cache and balance.

AI-infrastructure loops often add an ML system design round. Practise it with the [AI infrastructure designs](system-design/ai-infrastructure/README.md): an LLM inference gateway, a GPU scheduler, a training platform, model serving.

### Cloud: learn one deeply

The AWS and Terraform unit covers VPC, IAM, ECS on Fargate, RDS, S3, SQS, ALB, CloudWatch and budgets. It's planned offline, so **apply it once** (with the budget and clean-up in the guide) so you can say you ran it, not just planned it.

It doesn't cover EC2 directly, EKS, Lambda, DynamoDB or SNS. If your target roles ask for them, close the gap with a small project: for example, run your Kubernetes chart on EKS, or fan events out through SNS to SQS.

## 8. Certifications (optional)

Certificates don't replace the evidence above, but some postings filter on them. Book one only after the module or track that covers it, so the studying fills gaps rather than starting from zero. These were current on 2026-10-29; check the vendor's page for the current exam version and price before booking.

| Certificate | Fits | What to study beyond the Blueprint |
|---|---|---|
| Certified Kubernetes Administrator (CKA) | Cloud, AI | Speed at the command line: etcd backup and restore, kubeadm upgrades, node troubleshooting |
| Certified Kubernetes Security Specialist (CKS), after CKA | Cloud | Runtime security (Falco), AppArmor and seccomp, image scanning |
| HashiCorp Terraform Associate (004) | Cloud | Terraform Cloud, workspaces, state commands |
| AWS Solutions Architect – Professional (SAP-C03) | Cloud | Multi-account design, migration, hybrid networking, cost optimisation |
| Google Cloud Professional Cloud Architect | Cloud | GCP's services and the exam's case studies |
| NVIDIA AI Infrastructure and Operations, Associate (NCA-AIIO); later the Professional (NCP-AII) | AI | GPU hardware, networking and operations. The Professional expects hands-on data-centre experience |
