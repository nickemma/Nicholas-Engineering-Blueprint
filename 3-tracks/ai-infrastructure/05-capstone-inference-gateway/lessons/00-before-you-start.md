# 00 Before you start

> Inference gateway capstone · Setup

Continue from [A Rust inference gateway](../../03-rust-inference-gateway/README.md). The capstone keeps the parser, tokenizer client, quota, and HTTP deadline from that build. It adds a documented chat API profile, paired benchmarks, and a source package that can be reviewed independently.

<!-- continue: ../../03-rust-inference-gateway -->

Use Linux, Rust 1.94 or later, Cargo, rustfmt, Clippy, Bash, and Python 3. The loopback correctness gate uses a local model fixture. The real model benchmark additionally uses Docker and the Qwen/llama.cpp assets pinned in the serving lesson. [CPU serving setup](../../02-serving-and-scaling-models/lessons/02-a-real-model-and-honest-streaming-measurements.md)

From the Blueprint root, replay the prerequisite and keep its scratch directory.

~~~bash
export blueprint="$PWD"
python3 scripts/replay_lessons.py --keep 3-tracks/ai-infrastructure/03-rust-inference-gateway
~~~

Enter the directory printed by the replay. Keep one copy per experiment if you change the workload.

## Write the design first

> ~2 h, before lesson 01

Before the lessons show you a design, write your own. Create `DESIGN.md` in your workspace from the template on [Write the design before you build](../../../design-docs.md), review it against that page's checklist (and, if you like, have an AI review it and judge each point), and fix what fails. Don't read lesson 01, the ADR or the evidence until you have: the point is to find out what you would have decided.

Your design should answer at least these questions:

- A caller has a token allowance, but a request's output length isn't known until it finishes. What do you charge before it starts, and what happens to the charge when it ends early, or the caller hangs up?
- Where does admission happen, relative to authentication and to the call to the model? What does a refused caller get back, and what should it do next?
- When a client disconnects mid-stream, how does that reach the model server, and how will you show the model's generation slot is really freed, not just your own task?
- Which of TTFT, TPOT and goodput matter most to your callers, and how will you measure each from the client's side?
- Of the eager and the typed decoder, which do you expect to be faster, by how much, and will callers notice? What result would show the parser isn't what limits them at all?

Leave **What changed** empty. You'll fill it in after the gate, and the export won't package your project without it.
