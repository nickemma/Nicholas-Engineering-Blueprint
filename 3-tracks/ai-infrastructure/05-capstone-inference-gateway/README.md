# 05 Capstone · An inference gateway

> AI infrastructure track · Time 2 weeks at 12–15 hours a week · Builds on [A Rust inference gateway](../03-rust-inference-gateway/README.md) · Status ready

Ship a Rust gateway with an OpenAI-compatible streaming text-chat profile. Use authenticated model discovery, bounded admission, weighted per-tenant token reservations, and cancellation across both HTTP connections. Compare an eager JSON decoder and a typed decoder on the same CPU model. Use a fixed parser replay to locate CPU work and a whole-request benchmark to measure what callers see.

Start with [Before you start](lessons/00-before-you-start.md). The independent output is a source package with a design decision record, reproducible commands, raw samples, and before-and-after flame graphs.

## What you'll have at the end

In plain terms, you'll have a small server that sits between apps and a language model, and keeps the model from being overrun.

- **An OpenAI-style gateway in Rust.** Any app that speaks the OpenAI chat API, including the official Python SDK, can point at your gateway, list the model and stream an answer token by token.
- **It refuses what it can't afford.** Each caller has a token allowance. Before a request reaches the model, the gateway charges the prompt plus the requested output limit, and it turns callers away when the model is already busy.
- **It cleans up when a caller leaves.** If a client hangs up halfway through an answer, the gateway closes the connection to the model too and frees the slot.
- **Two builds you can compare.** One parses the model's stream the slow, obvious way, and one parses it with typed decoding. A profiler shows exactly where the CPU time goes in each.
- **A package someone else can rebuild.** It contains locked source, the commands, your raw measurements, two flame graphs, and a one-page design record explaining your choices.
- **Your own design, checked against reality.** Before lesson 01 you write a short design document with your own choices and how you'd measure them; after the gate you record what changed and why. [Write the design before you build](../../design-docs.md)

Words you'll meet:

- **TTFT:** time to first token, meaning how long until the first word of the answer arrives.
- **TPOT:** time per output token, meaning how fast the rest of the answer streams.
- **Goodput:** tokens per second from requests that actually finished correctly.
- **Admission:** deciding at the door whether a request may start.

## A sample session

This is real output from the finished gateway, with the Qwen model running in llama.cpp and `$TOKEN` set to one of the two caller credentials. [Lesson 05](lessons/05-package-the-project-and-decision-record.md) shows how to start both. The first command lists the model. The second streams an 8-token answer, filtered with `grep` down to the text, the token count and the end marker. The third has no credential. The last one sends three long requests at once to a gateway with two generation slots.

~~~text
$ curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8080/v1/models
{"data":[{"created":0,"id":"switchyard","object":"model","owned_by":"switchyard"}],"object":"list"}

$ curl -sN -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
    -d '{"model":"switchyard","stream":true,"max_tokens":8,"temperature":0,
         "stream_options":{"include_usage":true},
         "messages":[{"role":"user","content":"Name one river in Africa."}]}' \
    http://127.0.0.1:8080/v1/chat/completions \
  | grep -o '"content":"[^"]*"\|"completion_tokens":[0-9]*\|\[DONE\]'
"content":"One"
"content":" river"
"content":" in"
"content":" Africa"
"content":" is"
"content":" the"
"content":" Nile"
"content":" River"
"completion_tokens":8
[DONE]

$ curl -si http://127.0.0.1:8080/v1/models    # no credential
HTTP/1.1 401 Unauthorized
content-type: application/json
www-authenticate: Bearer
content-length: 70
connection: close

{"error":{"message":"authentication required","type":"gateway_error"}}

$ LONG_ANSWER='{"model":"switchyard","stream":true,"max_tokens":128,"temperature":0,"messages":[{"role":"user","content":"Describe the Nile in detail."}]}'
$ ask() { curl -s -D - -o /dev/null -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
    -d "$1" http://127.0.0.1:8080/v1/chat/completions | grep -iE '^(HTTP|retry-after)'; }
$ for i in 1 2 3; do ask "$LONG_ANSWER" & done; wait    # the gateway has 2 slots
HTTP/1.1 200 OK
HTTP/1.1 200 OK
HTTP/1.1 503 Service Unavailable
retry-after: 1
~~~

The model's words and the order of the three status lines can differ on your machine. What must match is the shape: the text arrives in pieces, usage comes before `[DONE]`, a request without a credential gets 401, and the request that finds both slots busy gets 503 with `Retry-After`, not a long wait.


## Tools

| Tool | Version | What it's for | Where you met it |
|---|---|---|---|
| Rust, Cargo, rustfmt, Clippy | 1.94 or later | Build, format and lint the gateway | [Core 04](../../../2-core/04-rust-foundations/README.md), [Core 05](../../../2-core/05-rust-for-systems/README.md) |
| Tokio and Hyper (crates, locked in `Cargo.lock`) | as locked | The async runtime and the HTTP/1 server and client | [AI 03](../03-rust-inference-gateway/README.md) |
| Python 3 | 3 | The benchmark client and its tests | [Foundations 04](../../../1-foundations/04-python-and-the-internet-from-zero/README.md), [Core 02](../../../2-core/02-python-runtime-and-honest-measurement/README.md) |
| Docker | a recent release | Runs the model server for the real-model benchmark | [Core 03](../../../2-core/03-docker-and-postgres/README.md) |
| llama.cpp server, CPU image pinned by digest | as pinned | Serves the model on your CPU | [AI 02 lesson 02](../02-serving-and-scaling-models/lessons/02-a-real-model-and-honest-streaming-measurements.md) |
| Qwen2.5-0.5B-Instruct, GGUF `q4_k_m` | checksum pinned | The model itself | [AI 02 lesson 02](../02-serving-and-scaling-models/lessons/02-a-real-model-and-honest-streaming-measurements.md) |
| pprof-rs and inferno (crates, behind a Cargo feature) | pprof 0.15.0 | Sample CPU stacks inside the process and draw the flame graph | **New here**, in [lesson 03](lessons/03-profile-the-parser-in-isolation.md). Reading flame graphs is from [Core 06 lesson 03](../../../2-core/06-linux-networking-and-profiling/lessons/03-computing-cpu-profiles-and-flame-graphs.md). |
| OpenAI Python SDK | 3.57.0 | Optional: proves a real client library works through your gateway | **New here**, in [lesson 04](lessons/04-run-the-pinned-cpu-model-matrix.md), for the gate's `bench/sdk_smoke.py`. Earlier modules call the OpenAI-style HTTP API directly. |

## What your machine needs

- **Operating system:** Linux on x86-64. The reference ran on an 8-core laptop CPU, with no GPU.
- **Disk:** about 4 GB free. That's roughly 1.5 GB for the Rust builds, 0.5 GB for the model and 1.2 GB for the llama.cpp image.
- **Memory:** about 1 GB free beyond what the build needs. The model server used about 140 MiB here, because llama.cpp maps the 0.5 GB model file instead of copying it.
- **Downloads:** the Rust crates on the first build, the model (491 MB) and the llama.cpp image. The model and image are only needed for the real-model benchmark; the gate and the parser replay run without them.
- **Docker:** needed for the real-model benchmark only.

## What you hand in

- [ ] The gate passes for both decoder builds ([lesson 06](lessons/06-run-the-capstone-gate.md)).
- [ ] A source package with a lockfile, from the export in [the gate](gate/README.md), that rebuilds in an empty directory.
- [ ] A README with the commands to run the gateway and reproduce every measurement.
- [ ] Your raw benchmark samples: every request, including the failed ones, with the model digest and binary hashes.
- [ ] Before and after flame graphs from the same fixed parser replay, plus the unprofiled timings.
- [ ] A design decision record covering capacity, cancellation, what counts as a completed answer, and what your measurements do and don't show.
- [ ] Your `DESIGN.md`, written before lesson 01, with its **What changed** section filled in after the gate ([Write the design before you build](../../design-docs.md)).

## Lessons

| Week | # | Lesson | What you'll build and check |
|---|---|---|---|
| 1 | 01 | [Publish a streaming chat contract](lessons/01-publish-a-streaming-chat-contract.md) | Add discovery, support both output-limit fields, and keep usage validation independent of caller visibility. |
| 1 | 02 | [Measure the client-observed stream](lessons/02-measure-the-client-observed-stream.md) | Record first content, TPOT, and completed output tokens. |
| 1 | 03 | [Profile the parser in isolation](lessons/03-profile-the-parser-in-isolation.md) | Build comparable release binaries, sample CPU stacks, and time a fixed replay. |
| 2 | 04 | [Run the pinned CPU model matrix](lessons/04-run-the-pinned-cpu-model-matrix.md) | Run matching requests at two concurrency levels against a verified Qwen model. |
| 2 | 05 | [Package the project and decision record](lessons/05-package-the-project-and-decision-record.md) | Produce a standalone project with a lockfile, reproducible commands, and evidence. |
| 2 | 06 | [Run the capstone gate](lessons/06-run-the-capstone-gate.md) | Verify both decoder builds and catch an invalid completed-token measurement. |

## The gate

The [gate](gate/README.md) checks the stream contract, per-tenant reservations, cancellation, and connection deadlines in both builds. The benchmark client must exclude an EOF response even when it received text and token usage. The reference also exercised the Python OpenAI SDK against the real model through the gateway.

In the reference, 64 measured requests completed across the paired model runs. The typed parser processed the fixed replay about 3.5× as fast on this host. The whole-request measurements were close in the short CPU experiment. [Benchmarks and flame graphs](evidence/README.md)

## What good looks like

What this module's skills look like at three levels of experience. The gate checks what you built. Use these rows to judge how well you understand it and what to aim for next.

| Level | Here, you can… |
|---|---|
| Junior | Run the harness and distinguish first content, TPOT, and completed-token throughput. |
| Intermediate | Reproduce both decoder builds and prove that refusals and cancellation are visible in their counts. |
| Senior | Defend the experiment, explain what the flame graphs show, and state what more evidence a rollout needs. |

## Practice

- [Exercises](exercises.md). Find the next operating limit with a plan frozen before the run, and add a per-tenant slot share measured under real load.
- [Self-check](self-check.md). Describe the benchmark and gateway decisions from memory.
- [Gate and source export](gate/README.md). Rebuild the module or package the capstone for review.
