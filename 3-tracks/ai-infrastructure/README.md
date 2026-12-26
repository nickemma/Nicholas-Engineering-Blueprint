# Track: AI infrastructure

> About 37–41 weeks: 27–31 of its own, depending on the capstone you pick, plus 10 in shared units · Builds on: the end of the core · Status: ready

## Who it's for

You want to build and run the systems that serve, train and secure models: inference platforms, model gateways, GPU fleets.

## Roles it targets

AI Infrastructure Engineer; Inference Engineer; LLM Serving Engineer; GPU Platform Engineer; ML Infrastructure Engineer; ML Platform Engineer; MLOps Engineer. See [career.md](../../career.md).

## Shared units it needs

Skip any you've already done on another track.

- [Kubernetes and delivery](../shared-units/kubernetes-and-delivery/README.md) (6 weeks)
- [Tenancy and abuse control](../shared-units/tenancy-and-abuse-control/README.md) (4 weeks)

## Parts

| Part | What you learn and build |
|---|---|
| [01 ML for infrastructure](01-ml-for-infrastructure/README.md) | Data contract, pipeline to Parquet, training basics in PyTorch, MLOps, privacy |
| [02 Serving and scaling models](02-serving-and-scaling-models/README.md) | The serving platform, TTFT/TPOT, batching, KV caches, Ray, distributed training, CUDA memory, cost |
| [03 A Rust inference gateway](03-rust-inference-gateway/README.md) | Bounded SSE framing, weighted token buckets, HTTP cancellation, and routing to the model server that remembers the prompt |
| [04 Securing the AI layer](04-securing-the-ai-layer/README.md) | The agent, prompt injection, tool authorization, tenant leaks, cost attacks, AI supply chain |
| [05 Capstone: an inference gateway](05-capstone-inference-gateway/README.md) | An OpenAI-compatible gateway, benchmarked for TTFT, TPOT and throughput |
| [06 Vector and hybrid search](06-vector-and-hybrid-search/README.md) | Nearest-neighbour graphs, quantization, BM25, fusion judged on real questions, tenant filters, crash-safe live writes. Only if you pick the hybrid search engine |
| [07 Capstone: a hybrid search engine](07-capstone-hybrid-search-engine/README.md) | Four shards with copies behind a coordinator, second requests on a budget, answers that say what's missing, checked through chaos |

**Pick one capstone:** the inference gateway (05), or the hybrid search engine (06, then 07). Both come after parts 01–04.

**Optional deep dives:** C++ and CUDA for reading AI infrastructure, MapReduce/Spark and COST, backprop by hand, gradient-boosted trees, AIOps, Megatron-style parallelism, the red-team exercise.

## Optional study

[AI infrastructure deep dives](deep-dives/README.md) cover distributed data processing, boosted trees, backpropagation, and operational anomaly detection.
