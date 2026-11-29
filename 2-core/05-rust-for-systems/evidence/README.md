# Core 05 evidence

Captures from the drills, the module's programs, the full gate and a set of deliberately broken copies. Everything ran as user `ada` in an Ubuntu 24.04 container, with stable Rust 1.100.0 for the native and integration checks, and nightly-2026-03-25 with Miri, `rust-src` and cargo-fuzz 0.13.1 for the instrumented ones. ThreadSanitizer needs to switch off address randomisation, so its runs used Docker's `--security-opt seccomp=unconfined`.

| Capture | Observed result |
|---|---|
| [Drills](lessons/drills/) | Full output of every drill this module adds, compiler errors included, regenerated with Core 04's [capture-drills.sh](../../04-rust-foundations/evidence/capture-drills.sh). `forgot_drop` deadlocks on purpose and ends at the 30-second limit (exit 124) |
| [Layout](lessons/01-layout.txt) · [Cursor tests](lessons/02-frame.txt) · [C wrapper](lessons/03-native.txt) | The `repr(C)` header's offsets, and the cursor and wrapper tests on the finished package |
| [Single owner](lessons/04-writer.txt) · [Publication](lessons/05-publish.txt) · [Ring](lessons/06-ring.txt) | 100 records from four producers through one writer; release/acquire published 42; 20,000 ordered values through the ring |
| [Polling](lessons/08-poll.txt) · [Pinning](lessons/09-pin.txt) | The hand-written executor reached `Ready` after a wake. A pinned handle moved without moving its value, and `Pin::new` was refused for a `!Unpin` type |
| [Full gate](gate/extended.txt) · [native part](gate/native.txt) | `gate/run.sh --extended`: formatting, Clippy, tests, the native ring transfer, Loom, Tokio, PyO3, Miri, TSan, ASan and 10,000 fuzz runs, all passing |
| [Loom](gate/loom.txt) · [Miri](gate/miri.txt) · [TSan](gate/tsan.txt) · [ASan](gate/asan.txt) · [Fuzz](gate/fuzz.txt) | Each tool on the real code: three Loom models (including the expected Relaxed-flag counterexample), 32 transfers under Miri, 20,000 under TSan, the C wrapper under ASan, and 10,000 fuzz inputs from a valid-frame seed |

Each tool also ran against a copy broken on purpose, to show it can fail:

| Broken copy | Caught by |
|---|---|
| `try_pop` loads `write` with `Relaxed` instead of `Acquire` | [Loom](gate/loom-weakened.txt) (causality violation), [Miri](broken/miri-weakened-ring.txt) (data race between the slot write and read) and [TSan](broken/tsan-weakened-ring.txt) (data race at the same two lines). The plain tests passed |
| `sum` passes `len + 1` to C | [ASan](broken/asan-heap-overflow.txt): a one-byte heap-buffer-overflow read inside the C function |
| Lesson 03's `one_past` drill | [Miri](broken/miri-one-past.txt): a read at offset 3 through a borrow of offsets 0 to 3 |
| `next_frame` empties the cursor on an error | [The fuzzer](broken/fuzz-cursor-drops-input.txt), within a few mutations of the seed, with the crashing input saved |
| [Clean replay](gate/replay.txt) | All 239 lesson actions replayed from a fresh working directory, including the native gate |

The Loom model uses capacity one, the native stress test capacity eight, and the fuzz run one seed with a fixed budget. Each check covers what its counts say, and no more.
