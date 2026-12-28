# 06 Capstone: your own inference engine

> ML systems track · Time 3 weeks at 12–15 hours a week · Builds on [Inside an inference engine](../05-inside-an-inference-engine/README.md) · Status ready · The track's capstone

## What you'll build

Turn the engine from module 05 into a server that any OpenAI client can talk to. It streams words as they're written, says no to what it can't do, notices when somebody hangs up, and comes back when it's killed. Then you put it next to llama.cpp, find out why it's slower, and cut its lead almost in half. A script for a T4 does the same with vLLM and a model of 1.1 billion weights.

**You don't need a GPU to finish it.** The server and the gate run on the CPU, with the small model. The comparison with vLLM needs a T4 and is optional. On ours, vLLM wrote about 2.4 times as many tokens a second.

Start with [Before you start](lessons/00-before-you-start.md).

## What you'll have at the end

In plain terms, you'll have a small version of what companies pay for by the token, and you'll know every line of it.

- **A contract that holds.** Eleven fields that would change the answer are refused, not ignored. Half an answer never looks like a whole one.
- **The same words for everybody.** 40 people at once get exactly what each would get alone.
- **Nothing lost when people leave.** A client that hangs up is noticed in a fifth of a second, and its memory is back one step later.
- **Promises checked in chaos.** 28 people who hang up, talk nonsense and read slowly, with too little memory and a server that's killed three times.
- **A fair comparison.** 200 texts, the same as llama.cpp's to the letter. Then the speed, and an explanation for each gap that an experiment could have refuted.
- **A reader for real weights.** Any Llama of the first generation, from the files as Hugging Face keeps them.
- **A gate that checks the checks:** ten planted bugs, each caught by name.
- **Your own design, checked against reality.** You write a short design document before lesson 01, and record what changed, and why, at the end. [Write the design before you build](../../design-docs.md)

Words you'll meet:

- **Server-sent events:** an HTTP answer that stays open and gets longer, one event at a time.
- **Ticket:** what crosses the counter between HTTP and the engine: an order, and a queue for its events.
- **Page fault:** a program touches memory that the kernel hasn't handed out yet, and has to wait for it.
- **safetensors:** a file with a list of tensors in front, and then nothing but their numbers.

## A sample session

This is real output from the finished project, with the small model on a CPU:

~~~text
$ curl -N localhost:8080/v1/completions -d '{"prompt": "Once upon a time", "max_tokens": 5, "temperature": 0, "stream": true}'
data: {"id": "cmpl-5a7c5561ad88", "object": "text_completion", "created": 1798404767, "model": "stories260K", "choices": [{"index": 0, "finish_reason": null, "text": ","}]}

data: {"id": "cmpl-5a7c5561ad88", "object": "text_completion", "created": 1798404767, "model": "stories260K", "choices": [{"index": 0, "finish_reason": null, "text": " there"}]}

data: {"id": "cmpl-5a7c5561ad88", "object": "text_completion", "created": 1798404767, "model": "stories260K", "choices": [{"index": 0, "finish_reason": null, "text": " was"}]}

data: {"id": "cmpl-5a7c5561ad88", "object": "text_completion", "created": 1798404767, "model": "stories260K", "choices": [{"index": 0, "finish_reason": null, "text": " a"}]}

data: {"id": "cmpl-5a7c5561ad88", "object": "text_completion", "created": 1798404767, "model": "stories260K", "choices": [{"index": 0, "finish_reason": null, "text": " little"}]}

data: {"id": "cmpl-5a7c5561ad88", "object": "text_completion", "created": 1798404767, "model": "stories260K", "choices": [{"index": 0, "finish_reason": "length", "text": ""}]}

data: [DONE]
$ curl localhost:8080/v1/chat/completions -d '{"messages": [{"role": "user", "content": "Tom had a red ball"}], "max_tokens": 30, "temperature": 0}'
{"id": "cmpl-10df57dc2bf3", "object": "chat.completion", "created": 1798404767, "model": "stories260K", "choices": [{"index": 0, "finish_reason": "length", "message": {"role": "assistant", "content": ". He liked to play with his toys. He liked to play with his toys. He liked to play with his"}}], "usage": {"prompt_tokens": 9, "completion_tokens": 30, "total_tokens": 39}}
$ curl localhost:8080/v1/completions -d '{"prompt": "Once", "n": 3}'
{"error": {"message": "this server can't do n", "type": "invalid_request_error", "code": 400}}
$ timeout 0.3 curl -sN localhost:8080/v1/completions -d '{"prompt": "Once", "max_tokens": 400, "temperature": 0, "stream": true}' | grep -c '^data'
55
$ sleep 1; curl localhost:8080/stats
{"open": true, "inside": 0, "running": 0, "waiting": 0, "pages": 512, "free": 512, "evictions": 0, "steps": 95, "tokens_read": 108, "busy_s": 0.48, "served": 2, "cancelled": 1, "refused": 0}
~~~

What must match: the words, the `400`, and 512 free pages after the last client has left.

## Tools

| Tool | Version | What it's for | Where you met it |
|---|---|---|---|
| Python | 3.12 | The server, with its own HTTP module and nothing else | [Core 02](../../../2-core/02-python-runtime-and-honest-measurement/README.md) |
| PyTorch and Triton | 2.15.0 and 3.9.0 | The model, and the kernel that reads pages | [Module 05](../05-inside-an-inference-engine/README.md) |
| Docker | any recent one | The lab's image, and llama.cpp's server | The deep dive |
| llama.cpp | `ghcr.io/ggml-org/llama.cpp:server`, build b12030 here | The rival on the CPU | [AI 02](../../ai-infrastructure/02-serving-and-scaling-models/README.md) |
| vLLM | 0.36.0 | The rival on the T4, optional | [AI 02](../../ai-infrastructure/02-serving-and-scaling-models/README.md) |

## What your machine needs

- **Operating system:** Linux with Docker, or WSL. No GPU.
- **Memory and disk:** 2 GB free memory, and 2 GB of disk for llama.cpp's image and a copy of the lab.
- **Downloads:** a model of 30 MB, and llama.cpp's image.
- **Quiet:** lesson 04 measures, so close anything heavy while it runs.

## What you hand in

- [ ] The gate passes ([lesson 05](lessons/05-run-the-gate.md)), and module 05's gate still passes on the same directory.
- [ ] A README that a stranger can follow to start the server, talk to it and check it.
- [ ] `results/README.md`: your comparison, the largest gap and its reason, and what your numbers don't show.
- [ ] `gpu/DUEL.md` with your predictions. If you get a T4, with the results, too.
- [ ] Your `DESIGN.md`, written before lesson 01, with its **What changed** section filled in at the end.
- [ ] A source archive that passes its own gate in an empty directory.

## Lessons

| Week | # | Lesson | What you'll build and check |
|---|---|---|---|
| 1 | 00 | [Before you start](lessons/00-before-you-start.md) | A workspace made from module 05's, and your own design first. |
| 1 | 01 | [The contract: streaming, cancel, limits](lessons/01-the-contract.md) | The HTTP side, tested without a model. Letters that arrive whole, and errors that look like errors. |
| 1 | 02 | [Scheduler and kernels in one server](lessons/02-scheduler-and-kernels-in-one-server.md) | One thread that owns the engine. A leak that no answer would ever show. |
| 2 | 03 | [Chaos](lessons/03-chaos.md) | A keeper, five promises, and a bug that restarting hides. |
| 2–3 | 04 | [Against a reference engine, and the report](lessons/04-against-a-reference-engine.md) | llama.cpp on the CPU, real weights, a suspect who was innocent, and a script for the T4. |
| 3 | 05 | [Run the gate](lessons/05-run-the-gate.md) | Ten planted bugs, your design read again, and an archive. |

## The gate

One command checks the HTTP side with a desk that isn't real, the server with random requests, the whole program while it's killed, and the weights. Then it plants ten bugs that must each be caught by name. It needs no GPU and no network, and takes about a minute. [Gate](gate/README.md) · [Evidence](evidence/README.md)

## What good looks like

What this module's skills look like at three levels of experience. The gate checks what you built. Use these rows to judge how well you understand it and what to aim for next.

| Level | Here, you can… |
|---|---|
| Junior | Start the server, stream from it with an OpenAI client, and explain each status that it can answer with. |
| Intermediate | Explain why one thread owns the engine, add a promise to the chaos run, and compare two servers in a way that's fair. |
| Senior | Say where a step's time goes and prove it, know which bottleneck is worth fixing first, and name what this server would need before a company could rely on it. |

## Practice

- Give the engine a process of its own, and replace a server without losing an answer. [Exercises](exercises.md)
- Explain the design and its limits from memory. [Self-check](self-check.md)
- Pack it up for somebody else to check. [Gate and export](gate/README.md)
