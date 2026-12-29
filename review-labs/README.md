# Review labs

Code is cheap now. A teammate writes it, an AI assistant writes it, and it arrives with tests that pass. What's left is judgment: is this change safe to merge, and how would you know?

Each review lab gives you a pull request against the system you've just built. The pull request is reasonable, it's tidy, and its tests pass. It also fails under load, under faults, or when the process crashes, in ways its tests never exercise. You write the review first, with a reproduction for every finding. Then you run a gate that measures the failures, fix the code until the gate passes, and compare your review with a worked one.

**Review labs are required.** A module with a review lab isn't done until the lab's gate passes, and the gate won't pass without a `REVIEW.md` in the right shape.

## The labs

| Module | The pull request | Language | Time |
|---|---|---|---|
| [Core 01 Go runtime and reliable services](../2-core/01-go-runtime-and-reliable-services/review-lab.md) | Tell another service when a job finishes | Go | ~5 h |
| [Core 07 Distributed-systems fundamentals](../2-core/07-distributed-systems-fundamentals/review-lab.md) | Snapshot the saved state, so a restart replays less | Rust and Go | ~5 h |
| [Cloud and network 03 The proxy's control plane](../3-tracks/cloud-and-network/03-proxy-control-plane/review-lab.md) | Route each tenant to its origin, from a table the control plane streams | Rust | ~5 h |
| [ML systems 01 Kernels that use the whole GPU](../3-tracks/ml-systems/01-kernels-that-use-the-whole-gpu/review-lab.md) | A 16-bit matrix multiply that promises speed and accuracy | CUDA | ~5 h |
| [ML systems 02 Attention without the big matrix](../3-tracks/ml-systems/02-attention-without-the-big-matrix/review-lab.md) | Attention over a sliding window | Python (Triton) | ~5 h |
| [ML systems 03 What a compiler sees](../3-tracks/ml-systems/03-what-a-compiler-sees/review-lab.md) | A cache for compiled functions, and a pass that simplifies the graph | Python | ~5 h |
| [ML systems 04 Training on many machines](../3-tracks/ml-systems/04-training-on-many-machines/review-lab.md) | Checkpoints written in the background, while training goes on | Python | ~5 h |
| [ML systems 05 Inside an inference engine](../3-tracks/ml-systems/05-inside-an-inference-engine/review-lab.md) | An engine that keeps the pages of finished requests | Python | ~5 h |
| [Data infrastructure 01 A pipeline that people rely on](../3-tracks/data-infrastructure/01-a-pipeline-that-people-rely-on/review-lab.md) | Running totals for the customers' page | Python and SQL | ~5 h |
| [Data infrastructure 03 A query engine](../3-tracks/data-infrastructure/03-a-query-engine/review-lab.md) | Two rules that make left joins faster | Rust | ~5 h |
| [Security 02 Finding bugs](../3-tracks/security/02-finding-bugs/review-lab.md) | Fetch a customer's file from an address | Go | ~5 h |
| [Security 04 Detection and response](../3-tracks/security/04-detection-and-response/review-lab.md) | Fewer calls at night | Python and SQL | ~5 h |

## How to review a change

### Read for what the change creates

Read the description first, and write down what it promises: "never waits", "gives up after two seconds", "safe to retry". Then read every line of the diff, and list what the change **creates**:

| It creates | Ask |
|---|---|
| A goroutine, thread or task | What ends it? Follow every path, including the one where nobody is listening any more. |
| A queue, buffer, slice or map that grows | What bounds it? What happens at the bound: wait, refuse, or drop, and who finds out? |
| A call to another process | What if it's slow, down, or never answers? Where's the deadline, and what enforces it? |
| A file, socket or connection | Who closes it, on every path, including errors and timeouts? |
| A write that must survive | If the process is killed between any two lines, what's on disk? And if the power goes? See [Replacing a file safely](#replacing-a-file-safely) |
| A lock | What runs while it's held? Can that wait on something slow? |

Then check each promise in the description against the code. A promise that's true for the caller but not for the thing it calls, such as a timeout that stops the waiting but not the work, is a common shape of bug.

### Replacing a file safely

Many changes replace a file that must survive a crash: a snapshot, a config, a checkpoint. Overwriting it in place isn't safe, because a crash halfway leaves half the old file and half the new one. The safe way has four steps, and each one is there for a reason:

1. **Write the new contents to a temporary file** in the same directory, such as `state.tmp`.
2. **Sync the temporary file** (`fsync`, or `sync_all` in Rust). Until then, its contents may be only in memory.
3. **Rename it over the old file.** On Linux and every POSIX system, `rename` replaces the target in one step: any reader, and any restart after a crash, sees the whole old file or the whole new one. Don't delete the old file first. That opens a window with no file at all.
4. **Sync the directory.** A rename changes the directory, not the file, so the new name is durable only once the directory is synced. Open the directory itself and sync it, as `klog` does for a new log in [Core 04 lesson 07](../2-core/04-rust-foundations/lessons/07-append-a-record-and-sync-it.md).

Anything that depends on the new file, such as deleting what it replaces, waits until step 4 is done.

A process being killed and a power cut are different failures. After a kill, the kernel still has every change in memory, synced or not, and the next reader sees all of them. After a power cut, only what was synced is certain. So `kill -9` can test steps 1 and 3. Steps 2 and 4 need another way in: read the order of the calls with `strace`, or lay down by hand the files a power cut could leave.

### Reproduce before you claim

A finding without a reproduction is an opinion, and an author can reasonably push back on an opinion. A reproduction is a few commands that anyone can run to see the problem: start the service, make a dependency misbehave, and read a number that shouldn't be there.

You don't need special tools. A dependency that never answers is `nc -lk 127.0.0.1 7070`. The service's own `/metrics` shows queue depths and goroutine counts. `ss -tn` shows connections and their states. `kill -QUIT` prints every goroutine's stack from a running Go program. `kill -9` partway through a write shows what a crash leaves on disk.

### Say why the tests missed it

Every finding in a review lab passed the author's tests. Saying why is half the value of the finding, because it tells the author which test to add. The usual reasons are:

- the tests use a dependency that always answers, and answers quickly;
- the tests use small numbers, so nothing ever fills up;
- the tests check what is returned and never what is left behind, such as goroutines, open connections or files;
- the tests never kill the process, so they never see a half-finished write.

### Blocking or nit

- **Blocking:** merging it would lose or corrupt data, take the service down, grow without bound, hang, or break a promise in the description. The author must fix it, or show you're wrong.
- **Nit:** the code works, but could be clearer, cheaper, or more consistent with the rest of the codebase. The author may decline.

If you're not sure something is a bug, ask a question instead of asserting it. But try to reproduce it first: the attempt usually settles it.

### Write each finding so it can be checked

Write the review in `REVIEW.md` at the top of the module you're reviewing. The gate checks its structure, not its content:

- each finding is a `##` heading with a severity in brackets, `[blocking]` or `[nit]`, and a `file:line` from the change;
- each finding has a line starting with `Reproduce`, followed by a code block with the commands;
- there are at least three findings.

A finding looks like this. It's from an imaginary cache, not from any lab:

~~~markdown
## 2. [blocking] internal/cache/cache.go:42 A failed load is cached as an empty value

When the loader returns an error, Get stores the zero value under the key
anyway. Every later Get for that key returns empty, with no error, until
the entry expires an hour later.

Why the tests pass: the test loader never fails.

Reproduce:

```bash
LOADER_FAILS_FOR=10s bin/cached &   # the loader errors for its first 10 s
curl -s localhost:8080/get?key=a     # an error, as expected
sleep 10                             # the loader works again
curl -s localhost:8080/get?key=a     # 200 and "", for the next hour
```

Fix: store only what loaded successfully, and return the error.
~~~

Start with a one-line verdict ("Request changes: three blocking findings") so the author knows where they stand before reading the details.

### Then compare

Each lab ends with a worked review in a folded section. Open it only after your own review is committed. Two good reviewers rarely write the same list, so look for two things: what you missed and why, and what you found that the worked review didn't.
