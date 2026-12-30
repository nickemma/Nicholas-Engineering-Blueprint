# Systems Blueprint

<div align="center">

[![Lessons](https://github.com/nickemma/Nicholas-Engineering-Blueprint/actions/workflows/lessons.yml/badge.svg?branch=main)](https://github.com/nickemma/Nicholas-Engineering-Blueprint/actions/workflows/lessons.yml)
[![Site](https://github.com/nickemma/Nicholas-Engineering-Blueprint/actions/workflows/site.yml/badge.svg?branch=main)](https://www.systemsblueprint.tech)
![Go](https://img.shields.io/badge/go-1.26+-62c9ec?logo=go&logoColor=white)
![Rust](https://img.shields.io/badge/rust-1.94+-f29a6b?logo=rust&logoColor=white)
![Python](https://img.shields.io/badge/python-3.14-62c9ec?logo=python&logoColor=white)
[![License](https://img.shields.io/badge/license-Apache%202.0-f29a6b)](LICENSE)

**Learn the systems behind every app by building them, then breaking them.**

From your first terminal command to a system you ship and benchmark yourself: control planes in Go, data planes in Rust, and at the end of every module, a test that breaks what you built and checks what must still hold.

[Start learning](https://www.systemsblueprint.tech) • [The map](JOURNEY.md) • [Tracks](#pick-your-track) • [Interview practice](#practice-for-interviews) • [Careers](career.md)

</div>

---

## What you'll build

Everyone builds the same core: **Switchyard**, a Go control plane running a Rust data plane on Linux. It starts as one Go service answering one request. By the end it has your own Raft, a crash-safe log in Rust, a zero-copy wire between the two languages, and the security and operations to ship it. Then you pick a domain and build that domain's system.

~~~mermaid
flowchart LR
    F["Foundations<br/>your first command"] --> C["Core<br/>Switchyard: Go + Rust"]
    T["Test-out<br/>already a developer"] --> C
    C --> A["AI infrastructure"]
    C --> M["ML systems"]
    C --> D["Data infrastructure"]
    C --> S["Storage engines"]
    C --> N["Cloud and network"]
    C --> X["Security"]
~~~

## Pick your track

Each track ends with a capstone. Pick one:

| Track | You ship |
|---|---|
| [**AI infrastructure**](3-tracks/ai-infrastructure/README.md) | An OpenAI-compatible inference gateway, **or** a hybrid search engine that keeps answering while its machines fail |
| [**ML systems**](3-tracks/ml-systems/README.md) | Your own LLM inference engine, from the GPU kernels to a server that speaks OpenAI's format, compared with llama.cpp |
| [**Data infrastructure and engineering**](3-tracks/data-infrastructure/README.md) | A small data platform: your own pipeline, file format, query engine and tables on object storage, on several workers, compared with DuckDB |
| [**Storage engines**](3-tracks/storage-engines/README.md) | A distributed key-value store on your own LSM-tree engine, **or** a reservation engine that sells seats through Raft, **or** a stream processor measured against Kafka |
| [**Cloud and network**](3-tracks/cloud-and-network/README.md) | A programmable edge proxy measured against Envoy, **or** a container orchestrator on a runtime you wrote yourself |
| [**Defensive security engineering**](3-tracks/security/README.md) | A runtime security agent whose guard sits in the kernel and says no before something happens, **or** a guard between two networks that mustn't trust each other |

## Why you can trust it

- **You type every line.** The code is in the lesson, explained as it's built. There are no solution folders.
- **The outputs are real.** Every output a lesson shows was captured from a real run.
- **The lessons are tested.** CI rebuilds the code from the lessons themselves, for every change to `main`.
- **Every module ends with a gate.** It breaks something on purpose, and you pass only if your system survives.

## Start here

| You are… | Start with |
|---|---|
| **New to programming** | [Foundations 01: set up your machine](1-foundations/01-set-up-your-machine/README.md). It assumes nothing |
| **Already a developer** | The [test-out](1-foundations/test-out/README.md), one timed task. If you pass, go straight to the [core](2-core/01-go-runtime-and-reliable-services/README.md) |
| **Just looking around** | [JOURNEY.md](JOURNEY.md): every module with its time, gate and status |

## Practice for interviews

Do these alongside the modules:

- [**Interview rounds**](interviews/README.md): timed coding rounds with a checker, design drills, a behavioural round, and a script that draws the question for you.
- [**DSA**](dsa/README.md): algorithm patterns in Go and Python, linked to the real systems that use them. Start early.
- [**System design**](system-design/README.md): a rubric, an interview script and designs by track. Start from core 03.
- [**Maths**](math/README.md): queueing, proofs, linear algebra and probability, checked against something real.
- [**Ownership**](ownership/README.md): incidents, handoffs and postmortems, [a passing gate run you can link to](ownership/rerun-your-gate.md), and [your first open source contribution](ownership/contribute-to-open-source.md).

## What's in the repository

| Folder | What it holds |
|---|---|
| [1-foundations/](1-foundations) | For beginners: your machine, how computers work, Go, Python and the internet from zero |
| [2-core/](2-core) | For everyone: eight modules that build Switchyard, plus optional deep dives |
| [3-tracks/](3-tracks) | Six tracks, their capstones, and the units they share |
| [site/](site) | The source of [systemsblueprint.tech](https://www.systemsblueprint.tech) |
| [interviews/](interviews) | Timed rounds to practise with, and how to score them |
| [scripts/](scripts) | The checks CI runs, which you can run too |

Every module has the same shape: a `README.md`, `lessons/`, `gate/`, `exercises.md` and `self-check.md`. Its `evidence/` folder holds the raw runs behind the outputs. You don't need it to learn.

<details>
<summary><b>Check everything on your own machine</b></summary>

~~~bash
bash scripts/check_all.sh
~~~

This needs Go 1.26+, Python 3 with `uv`, `protoc`, and Rust. The lessons that use PostgreSQL, Redis, Kafka, RabbitMQ or OpenBao expect them running, as in CI ([lessons.yml](.github/workflows/lessons.yml)). RabbitMQ integration tests are skipped unless `RUNWAY_AMQP_URL` points at a broker.

</details>

## License

Copyright 2026 Nicholas Emmanuel. The code and the lessons are open source under the [Apache License 2.0](LICENSE): you can use, change and share them, as long as you keep the license and copyright notices and say what you changed.

---

## Author

**Nicholas Emmanuel** · [@nickemma](https://github.com/nickemma)

<div align="center">

[![LinkedIn](https://img.shields.io/badge/LinkedIn-0f1c2b?style=for-the-badge)](https://www.linkedin.com/in/techieemma/)
[![X](https://img.shields.io/badge/X-0f1c2b?style=for-the-badge&logo=x&logoColor=white)](https://twitter.com/techieemma)
[![GitHub](https://img.shields.io/badge/GitHub-0f1c2b?style=for-the-badge&logo=github&logoColor=white)](https://github.com/nickemma)
[![Medium](https://img.shields.io/badge/Medium-0f1c2b?style=for-the-badge&logo=medium&logoColor=white)](https://techieemma.medium.com/)

</div>
