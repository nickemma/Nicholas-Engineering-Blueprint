# 08 Run the gate

> Hybrid search engine capstone · Week 3 · Time: ~4 h · Builds on: 07

## The problem

It works on your machine, in a folder with weeks of history in it. Would it work in an empty one? Would your tests notice if someone broke it next month? And could a stranger check both, without asking you anything?

## The mental model

~~~text
 your workspace ──▶ build    formatting, Clippy, go vet, every test      does each part work?
                ──▶ labs     13 processes, made-up posts, faults         does it work together?
                             60 kills, 40 s of chaos                     and on a bad day?
                ──▶ controls 12 copies with one bug each ──▶ must FAIL   would you notice?
                ──▶ export   one archive, checked in an empty folder     could a stranger?
~~~

| Control | The bug it puts back | Lesson |
|---|---|---|
| Work that isn't counted | A search's permits are given back before its work ends | 01 |
| Fused on each shard | Places from different lists treated as equal | 02 |
| The model takes all the time | No time limit of its own | 03 |
| Manifest before the files | A copy that can't start after a crash | 04 |
| A log without its end | A sealed log treated as already complete | 04 |
| A copy of anything | No check whose copy this is | 04 |
| An empty copy answers | Searching before the first copy is complete | 04 |
| Asking twice without a budget | Hedging that feeds an overload | 05 |
| Busy counted as broken | Load that switches off healthy replicas | 05 |
| An old copy that doesn't say so | An answer that hides its age | 05 |
| Saved, though it wasn't | A write confirmed after one shard failed | 06 |
| Searches without a limit | Everybody let in, everybody late | 07 |

## The pattern

**Hand over something that proves itself.** Not "it worked when I tried it", but a command that a reviewer runs, and that fails when it should.

## Build it

### Step 1: Write the README

Create `README.md` in your workspace for someone who has never heard of this project. One page: what it is, one diagram, how to build it, how to start it, how to ask it something, how to check it, and what it doesn't do. Follow your own instructions in a new terminal, and fix what you'd left out.

### Step 2: Run the gate

~~~bash
SEARCH_EVIDENCE_DIR=results bash "$BLUEPRINT_ROOT/3-tracks/ai-infrastructure/07-capstone-hybrid-search-engine/gate/run.sh" "$PWD"
~~~

<!-- run: bash "$BLUEPRINT_ROOT/3-tracks/ai-infrastructure/07-capstone-hybrid-search-engine/gate/run.sh" "$PWD" -->

It takes about five minutes, and needs neither the corpus nor the model. Add `build`, `labs` or `controls` at the end to run one part. This is the middle of a run:

~~~text
== the whole system, on a made-up collection
  nDCG@10   p50 ms   p99 ms
  A      0.7020     1.72     3.14
  B      0.7127     1.64     3.63
  B - A: +0.0107 nDCG (-0.0038 to +0.0254)
  same ten in the same order: 25%, posts in common: 7.3 of 10
ok      four shards answer as well as one
ok      the copies give the leaders' answers
ok      in words, through the coordinator: nDCG@10 0.7127
  100/s: p50 3.9 ms, p99 13.7 ms, 0 of 500 failed, missing {}
ok      nobody waits for a frozen replica
ok      6 extra requests
  100/s: p50 3.4 ms, p99 5.5 ms, 0 of 200 failed, missing {'shard 1': 200}
ok      with shard 1 dead, every answer says so
  100/s: p50 3.9 ms, p99 6.4 ms, 0 of 200 failed, missing {}
ok      it's back, and nothing is missing
ok      the coordinator stops when it's asked to
  100/s: p50 3.0 ms, p99 155.7 ms, 0 of 300 failed, missing {'meaning': 300}
ok      without the model, words still find posts, and every answer says so
ok      the coordinator stops when it's asked to
  4000/s: p50 7.8 ms, p99 125.2 ms, 5164 of 8000 failed, missing {}
ok      too many searches: some are refused
ok      and at least 95% of the others are complete
~~~

The last line must be `search engine gate: pass`.

### Step 3: Run the old gate too

The capstone changed `vsearch`. Does it still keep its earlier promises?

~~~bash
bash "$BLUEPRINT_ROOT/3-tracks/ai-infrastructure/06-vector-and-hybrid-search/gate/run.sh" "$PWD"
~~~

It must say `search gate: pass`. If you had changed how files are written, or what a merge keeps, this is where you'd find out.

### Step 4: Weaken a test on purpose

In `coordinator/cluster/replica_test.go`, find `TestSecondRequestsStayRareWhenEverythingIsSlow` and change `extra > 30` to `extra > 3000`. Somebody might do that in good faith, because "it failed on the slow CI machine". All tests still pass. Run the gate's `controls`:

~~~text
gate: the asking twice without a budget control passed; it must fail
~~~

Put it back.

### Step 5: Hand it over

~~~bash
bash "$BLUEPRINT_ROOT/3-tracks/ai-infrastructure/07-capstone-hybrid-search-engine/gate/export.sh" "$PWD" results ~/switchyard-search-engine.tar.gz
mkdir /tmp/review && tar -xzf ~/switchyard-search-engine.tar.gz -C /tmp/review
cd /tmp/review/switchyard-search-engine && env -u BLUEPRINT_ROOT bash gate/run.sh . labs
~~~

The export refuses to pack a project without a README, without your own results, or with an empty **What changed**. The archive has your source, the gate and your results, and none of the corpus: those posts belong to the people who wrote them.

Then remove `/tmp/review`.

### Step 6: Be your own reviewer

Answer these in writing, in `DESIGN.md` or in your notes, and point to the line of code or the output that shows it:

1. A client was told "written". List everything that would have to go wrong for that post to be lost.
2. A search says `"missing":[]`. What exactly does that promise, and what doesn't it?
3. Which part would you replace first if the corpus grew a hundred times, and what would you measure before starting?

## Check it

- `search engine gate: pass`, with twelve `negative control:` lines above it.
- `search gate: pass`, from the module before.
- The archive passes `labs` in an empty folder, without `BLUEPRINT_ROOT`.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `gate: expected the lesson's code in …` | Your code differs where a control makes its change. Make that line match the lesson's |
| `the … control passed; it must fail` | The test for that bug no longer catches it |
| `this chaos run proved little` | The machine was too slow for the events to happen. Close other programs and run `labs` again |
| `FAILED  nobody waits for a frozen replica` | On a very slow machine, a normal answer takes 250 ms too. Look at the p50 printed above it |
| `unset CARGO_TARGET_DIR` | The lab starts `shard/target/release/vsd`, so it has to be built there |
| `address already in use` | Processes from an earlier run. `pkill -x vsd; pkill -x searchd` |

You've finished the capstone. Try the [exercises](../exercises.md), then answer the [self-check](../self-check.md) from memory.
