# 07 Package it and run the gate

> Reservation engine capstone · Week 3 · Builds on: lessons 01–06

## The problem

Six lessons built six pieces, and each lab checked its own. A reviewer needs more than that. They need one command that rebuilds everything from your source, runs every lab, and proves the labs would *notice* if a bug came back. And they need a package that does all of that on their machine, without the Blueprint checkout you built it in.

## The mental model

**A gate checks the checks.** Passing tests prove the code does what the tests ask. **Negative controls** prove the tests ask the right questions: each takes your code, puts back one bug these lessons taught you to avoid, and requires a named test or lab to fail with a named message. If a control passes, your checks no longer catch that bug, and the gate fails even though your code is correct.

~~~text
 your workspace ──▶ fmt, clippy, vet, every test under -race          does it work?
                ──▶ replicate, checkpoints, payments, chaos,          does it survive failure?
                    minority, disrupt labs
                ──▶ 11 copies, one bug each ──▶ must FAIL             would you notice if it broke?
                ──▶ bench, against the targets from lesson 06         is it still fast enough?
~~~

| Control | The bug it puts back | What must catch it |
|---|---|---|
| Wall clock in apply | Each peer reads its own clock (lesson 01) | `TestReplicasAgree` |
| Restore without verify | A checkpoint restored without checking its hashes (02) | `TestCheckpointRestores` |
| Restore forgets the expiry index | The Rust restore skips rebuilding `due` (02) | The Rust checkpoint test, seed 1 |
| Client settles its own payment | `POST /res` accepts an `Outcome` (03) | `TestClientsCannotSettlePayments` |
| Side effect in apply | A charge made inside apply (03) | The `payments` lab: who called the provider |
| Leader alone is a majority | `tryCommit` takes the highest match index (04) | The `minority` lab |
| Rebook without a seat check | A refused hold ignored during a rebooking (05) | `TestRebookIsAllOrNothing` |
| Offset before handling | The Kafka offset committed first (05) | The `disrupt` lab's `check` |
| One change per save | The old `replaceSuffix` (06) | `TestSeveralChangesShareOneSave` |
| No group commit | The drain loop runs zero times (06) | The `groupcommit` lab: entries per save |
| Ops without the token | The token check turned off (this lesson) | `TestOpsNeedsTheToken` |

## The pattern

**A self-contained, reproducible package.** The source with its lockfiles, the lab and the gate script, the design documents, and *your* measurements, in one archive that rebuilds and re-checks itself in an empty directory. Correctness is the verdict; performance targets catch regressions, set from your lesson 06 numbers with room for a slower machine.

## Build it

### Step 1: Close a hole the gate found

Writing the "ops without the token" control turned up a real bug. The control needs a test that sends `POST /ops` with bad credentials, and one of the cases tried was the bare token, with no `Bearer ` in front:

~~~text
Authorization: s3cret
~~~

`strings.CutPrefix` returns the string unchanged when the prefix is missing, plus a `found` flag that `ops` ignored. So the bare token passed the comparison. It isn't a disaster, since the caller still needs the token, but it's not the format the service promises, and the next change to that code might widen it. Check `found`, and add the test.

<details>
<summary>Implementation</summary>

In `internal/metad/ops.go`:

<!-- edit: internal/metad/ops.go -->
~~~go
func (r *Runtime) ops(w http.ResponseWriter, req *http.Request) {
	given, _ := strings.CutPrefix(req.Header.Get("Authorization"), "Bearer ")
	if r.opsToken == "" || subtle.ConstantTimeCompare([]byte(given), []byte(r.opsToken)) != 1 {
		http.Error(w, "not allowed", http.StatusForbidden)
~~~

Replace it with:

~~~go
func (r *Runtime) ops(w http.ResponseWriter, req *http.Request) {
	// CutPrefix hands back the whole header when the prefix is missing, so
	// check found too: a bare token is not a bearer token.
	given, found := strings.CutPrefix(req.Header.Get("Authorization"), "Bearer ")
	if !found || r.opsToken == "" || subtle.ConstantTimeCompare([]byte(given), []byte(r.opsToken)) != 1 {
		http.Error(w, "not allowed", http.StatusForbidden)
~~~

In `internal/metad/res_api_test.go`:

<!-- edit: internal/metad/res_api_test.go -->
~~~go
import (
	"testing"
~~~

Replace it with:

~~~go
import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
~~~

<!-- edit: internal/metad/res_api_test.go -->
~~~go
		t.Error("POST /ops accepted a negative delay")
	}
}
~~~

Replace it with:

~~~go
		t.Error("POST /ops accepted a negative delay")
	}
}

// POST /ops refuses a caller without the token before it reads the body.
func TestOpsNeedsTheToken(t *testing.T) {
	r := &Runtime{opsToken: "s3cret"}
	for _, header := range []string{"", "Bearer wrong", "s3cret"} {
		req := httptest.NewRequest("POST", "/ops", strings.NewReader(`{}`))
		if header != "" {
			req.Header.Set("Authorization", header)
		}
		w := httptest.NewRecorder()
		r.ops(w, req)
		if w.Code != http.StatusForbidden {
			t.Errorf("Authorization %q: answered %d, want 403", header, w.Code)
		}
	}
}
~~~

</details>

~~~bash
go test -race -count=1 -run TestOpsNeedsTheToken -v ./internal/metad
~~~

<!-- run: go test -race -count=1 -run TestOpsNeedsTheToken ./internal/metad -->

~~~text
=== RUN   TestOpsNeedsTheToken
--- PASS: TestOpsNeedsTheToken (…)
PASS
ok  	switchyard/metad/internal/metad
~~~

Without the `found` check:

~~~text
--- FAIL: TestOpsNeedsTheToken (…)
    res_api_test.go:69: Authorization "s3cret": answered 400, want 403
FAIL
FAIL	switchyard/metad/internal/metad
FAIL
~~~

The bare token got past the check and reached the body, which failed validation: 400. The test wants 403, refused before the body is read.

### Step 2: Turn the targets into checks, and give the gate its labs

Four changes to `lab/reservations.py`:

- **Targets.** `TARGETS` holds lesson 06's thresholds. `bench` parses each `resbench` line with `rate` and `seconds` and asserts the follower's search rate and p99, entries per save at 32 clients, the follower's catch-up time, fetches equal to installs, and the closure's handling time. The last line says every target was met.
- **Two small modes for the controls.** `minority` cuts the leader off from both followers and runs lesson 04's partition check. `groupcommit` runs 32 hold clients on a `DirectCluster` and asserts entries per save. Each takes seconds where `chaos` or `bench` take minutes, so a control that must fail fails fast.
- **Finding `verify.py`.** An exported project carries the Core 07 harness beside the lab file; a workspace finds it through `BLUEPRINT_ROOT`.
- **A quiet proxy.** The gate's first full run printed a `BrokenPipeError` traceback in the middle of `chaos`. The lab's link proxy was writing a checkpoint chunk back to a peer that had given up waiting, or been killed. Nothing was wrong: the peer asks again. But a traceback in a transcript makes every reader stop and look. The proxy now ignores a reader that hung up.

<details>
<summary>Implementation</summary>

In `lab/reservations.py`:

<!-- edit: lab/reservations.py -->
~~~python
from pathlib import Path
import secrets
~~~

Replace it with:

~~~python
from pathlib import Path
import re
import secrets
~~~

<!-- edit: lab/reservations.py -->
~~~python

core_gate = Path(os.environ["BLUEPRINT_ROOT"]) / "2-core/07-distributed-systems-fundamentals/gate"
sys.path.insert(0, str(core_gate))
import verify  # noqa: E402
~~~

Replace it with:

~~~python

# An exported project carries verify.py beside this file; a workspace finds
# it in the Core 07 gate.
if not Path(__file__).with_name("verify.py").is_file() and "BLUEPRINT_ROOT" in os.environ:
    sys.path.insert(0, str(Path(os.environ["BLUEPRINT_ROOT"]) / "2-core/07-distributed-systems-fundamentals/gate"))
import verify  # noqa: E402
~~~

<!-- edit: lab/reservations.py -->
~~~python
                pass
        self.send_response(status)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
~~~

Replace it with:

~~~python
                pass
        try:
            self.send_response(status)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass  # the fetching peer gave up or died; it asks again
~~~

<!-- edit: lab/reservations.py -->
~~~python

def bench(cluster, kafka):
~~~

Replace it with:

~~~python

def seconds(text):
    """Go's duration text, such as 990µs, 3.18ms or 1.2s, in seconds."""
    number, unit = re.fullmatch(r"([\d.]+)(µs|ms|s)", text).groups()
    return float(number) * {"µs": 1e-6, "ms": 1e-3, "s": 1}[unit]


def rate(line):
    """Throughput and p99 from a resbench line."""
    m = re.search(r": (\d+)/s, p50 \S+, p99 (\S+),", line)
    return int(m.group(1)), seconds(m.group(2))


def hold_ratio(cluster, leader, clients, n, leg="F0003"):
    """Runs hold cycles and reports how many entries each WAL save carried."""
    before = cluster.status(leader)
    out = resbench(cluster, "-leg", leg, "-clients", str(clients), "-n", str(n), "hold")
    after = cluster.status(leader)
    return out, (after["Saved"] - before["Saved"]) / max(after["Saves"] - before["Saves"], 1)


# The gate's targets. They're set from measurements on a laptop, with
# room for a slower machine; the ratios don't depend on the machine.
TARGETS = {"search_rate": 1000, "search_p99": 0.025, "per_save": 2.0, "catch_up": 5.0, "rebook": 3.0}


def bench(cluster, kafka):
~~~

<!-- edit: lab/reservations.py -->
~~~python
    for name, peer in (("leader", leader), ("follower", follower)):
        print(f"search on the {name}:", resbench(cluster, "-peer", str(peer), "-clients", "8", "-n", "8000", "search"))
    for clients, n in ((1, 200), (8, 800), (32, 1600)):
        before = cluster.status(leader)
        out = resbench(cluster, "-leg", "F0003", "-clients", str(clients), "-n", str(n), "hold")
        after = cluster.status(leader)
        per_save = (after["Saved"] - before["Saved"]) / max(after["Saves"] - before["Saves"], 1)
        print(f"hold on F0003: {out}; {per_save:.1f} entries per save")
~~~

Replace it with:

~~~python
    for name, peer in (("leader", leader), ("follower", follower)):
        out = resbench(cluster, "-peer", str(peer), "-clients", "8", "-n", "8000", "search")
        print(f"search on the {name}:", out)
    searches, p99 = rate(out)
    assert searches >= TARGETS["search_rate"] and p99 <= TARGETS["search_p99"], f"follower search too slow: {out}"
    for clients, n in ((1, 200), (8, 800), (32, 1600)):
        out, per_save = hold_ratio(cluster, leader, clients, n)
        print(f"hold on F0003: {out}; {per_save:.1f} entries per save")
    assert per_save >= TARGETS["per_save"], f"32 clients shared too few saves: {per_save:.1f} entries per save"
~~~

<!-- edit: lab/reservations.py -->
~~~python
          f"over its life it fetched {fetches} checkpoints and installed {installs}")
    for line in cluster.log(leader).splitlines():
~~~

Replace it with:

~~~python
          f"over its life it fetched {fetches} checkpoints and installed {installs}")
    assert took <= TARGETS["catch_up"], f"the follower took {took:.2f} s to catch up"
    assert fetches == installs, f"the follower fetched {fetches} checkpoints for {installs} installs"
    for line in cluster.log(leader).splitlines():
~~~

<!-- edit: lab/reservations.py -->
~~~python
    print(ok(service(cluster, kafka, "publish", json.dumps(CLOSURE))))
    print("rebook:", ok(service(cluster, kafka, "run")))
    check_legs(cluster)
~~~

Replace it with:

~~~python
    print(ok(service(cluster, kafka, "publish", json.dumps(CLOSURE))))
    out = ok(service(cluster, kafka, "run"))
    print("rebook:", out)
    handled = seconds(re.search(r"handled in (\S+),", out).group(1))
    assert handled <= TARGETS["rebook"], f"the closure took {handled:.2f} s to handle"
    check_legs(cluster)
    print("every benchmark target met:", ", ".join(f"{k} {v}" for k, v in TARGETS.items()))


def minority(cluster):
    """A leader cut off from both followers must not acknowledge a write."""
    cut = cluster.leader()["ID"]
    cluster.isolate(cut, True)
    partition_check(cluster, cut)
    cluster.isolate(cut, False)


def group_commit(cluster):
    """32 writers at once must share WAL saves."""
    leader = cluster.leader()["ID"]
    out, per_save = hold_ratio(cluster, leader, 32, 600)
    print(f"group commit: {out}; {per_save:.1f} entries per save")
    assert per_save >= TARGETS["per_save"], f"32 clients shared too few saves: {per_save:.1f} entries per save"
~~~

<!-- edit: lab/reservations.py -->
~~~python
            ttl = "2s" if provider else "15m"
            kind, every = (DirectCluster, 512) if mode == "bench" else (ReservationCluster, 64)
            with kind(root, metad, writer, inv, timetable, hold_ttl=ttl, every=every,
~~~

Replace it with:

~~~python
            ttl = "2s" if provider else "15m"
            kind, every = (DirectCluster, 512) if mode in ("bench", "groupcommit") else (ReservationCluster, 64)
            with kind(root, metad, writer, inv, timetable, hold_ttl=ttl, every=every,
~~~

<!-- edit: lab/reservations.py -->
~~~python
                    bench(cluster, kafka)
        finally:
~~~

Replace it with:

~~~python
                    bench(cluster, kafka)
                if mode == "minority":
                    minority(cluster)
                if mode == "groupcommit":
                    group_commit(cluster)
        finally:
~~~

</details>

### Step 3: Write the project's README

The README is the first file a reviewer opens. It says what the project is, what it needs, how to run the gate and each lab, and what each tool does.

<details>
<summary>Implementation</summary>

Create `README.md`:

<!-- file: README.md -->
~~~~markdown
# Switchyard reservation engine

A three-peer Go Raft group that sells airline seats. Each peer applies the committed log to a Rust seat inventory, run as a child process, and to Go order and payment state. Payments are taken through a saga that only the leader drives. A Kafka consumer rebooks passengers when operations close a hub. The state lives in checkpoint files beside the log, and the Raft snapshot carries only their manifest. [Design decisions](ADR.md) · [Design and what changed](DESIGN.md)

Build on Linux with Go 1.26.6+, Rust 1.89+, Python 3.11+ and Docker. The first build fetches pinned dependencies. Peers use Unix sockets; nothing listens on the network except the lab's Kafka broker, on loopback.

Run the whole gate:

~~~bash
export RES_EVIDENCE_DIR="$PWD/results"
bash gate/run.sh "$PWD"
~~~

It builds and tests both languages, runs the recovery labs, the disruption service and eleven negative controls, then the benchmarks. Pass `recovery`, `disrupt`, `controls` or `bench` after the workspace to run one part. The disruption and benchmark checks start `apache/kafka:4.1.0` in Docker; set `DISRUPT_BROKERS` to use a broker of your own.

| Lab mode | What it shows |
|---|---|
| `replicate` | Three peers apply the same log and print the same digest; a retried hold gets its first answer |
| `checkpoints` | A follower cut off past a compaction fetches the checkpoint files, verifies them and installs them |
| `payments` | Every payment ending, including a lost reply and a leader killed mid-charge, with one charge each |
| `chaos` | Concurrent buyers, leader kills, a partition and faulty payments; then every invariant over the history |
| `minority` | A leader cut off from both followers acknowledges no write |
| `disrupt` | A Dubai closure; the service dies halfway and a restart finishes the event; a duplicate changes nothing |
| `bench` | Search, hold throughput with entries per save, follower catch-up, checkpoint size, rebooking time |

Run one by hand from the workspace, after building the binaries the gate builds:

~~~bash
python3 -B lab/reservations.py replicate bin/metad "$METAD_WAL_WRITER" "$INV_BIN" day.csv
~~~

| Tool | Use |
|---|---|
| `cmd/metad` | A peer: Raft, the reservation machine, `POST /res`, `GET /search`, `POST /ops` |
| `cmd/resctl` | Load a schedule, offer, hold, pay, get, search, digest |
| `cmd/paysim` | A payment provider with scripted and seeded faults |
| `cmd/resload` | Many buyers at once, writing what each was told |
| `cmd/disrupt` | The disruption service: `seed`, `init`, `publish`, `run`, `check` |
| `cmd/resbench` | Search and hold benchmarks |
| `cmd/schedule` | Generate a schedule, print its stats or its graph |

Measurements from the machine this ran on are in [`evidence/`](evidence/README.md).
~~~~

In `.gitignore`, ignore the inventory's build output too:

<!-- edit: .gitignore -->
~~~text
*.sock
~~~

Replace it with:

~~~text
*.sock
/inventory/target/
~~~

</details>

### Step 4: Run the gate

From the workspace root:

~~~bash
bash "$BLUEPRINT_ROOT/3-tracks/storage-engines/07-capstone-reservation-engine/gate/run.sh" "$PWD"
~~~

<!-- run: bash "$BLUEPRINT_ROOT/3-tracks/storage-engines/07-capstone-reservation-engine/gate/run.sh" "$PWD" replay -->

It takes about 7 minutes on the machine these lessons were built on, most of it in the labs. Shortened, with the build and test lines and most of each lab's output left out:

~~~text
== build and test
== recovery
checkpoint 320: identical on all three peers {'inventory.json': '2cb1204f71f0e8dd', 'orders.json': '01196801e37f8a25'}
every charge without a leader change came only from leader 2
partition: cut-off peer 2 answered the write with 409 and searched at applied 551, then 551
no held orders, no open payments; captured 216700.00 = owed by tickets; all three peers at applied 1645
partition: cut-off peer 1 answered the write with 409 and searched at applied 279, then 279
== disruption service
after the restart: applied 3908: 15 flights late, 20 orders (54 pax) still stranded
digest unchanged by the duplicate: 793847d7e2d0f51f-d337ff4affd7debb (applied 3908 -> 3909)
== negative controls
negative control: wall clock in apply -> two replicas applied the same log and disagree
negative control: restore without verify -> a corrupted checkpoint was restored
negative control: client settles its own payment -> accepted true, want false
negative control: ops without the token -> want 403
negative control: rebook without a seat check -> want a refusal for C
negative control: one change per save -> invalid persisted suffix
negative control: restore forgets the expiry index -> seed 1
negative control: leader alone is a majority -> the cut-off peer acknowledged a write
negative control: side effect in apply -> charged by peers
negative control: no group commit -> 32 clients shared too few saves
negative control: offset committed before handling -> stranded orders have a flight with room
== benchmarks (no race detector, release Rust)
search on the follower: 8000 searches, 8 clients: 6282/s, p50 890µs, p99 3.85ms, max 6ms
hold on F0003: 1600 offer+hold+cancel cycles, 32 clients: 221/s, p50 128.56ms, p99 296.75ms, max 302ms; 6.8 entries per save
follower 2 restarted and caught up in 0.27 s; over its life it fetched 3 checkpoints and installed 3
rebook: ops-dxb-1: 15 flights late, 61 orders (149 pax) stranded; moved 41 orders (95 pax) in 1 rounds, 0 refused and replanned, 20 orders (54 pax) left without a seat; handled in 169ms, 2.44s after it was published
every benchmark target met: search_rate 1000, search_p99 0.025, per_save 2.0, catch_up 5.0, rebook 3.0
gate: all passed
~~~

The last line must be `gate: all passed`. Read it section by section:

- **Build and test:** Rust formatting, Clippy with warnings as errors, the inventory tests, both Rust programs in debug and release; `gofmt`, `go vet`, and every Go test under the race detector. The gate finds the Rust binaries through `cargo metadata`, so a custom `CARGO_TARGET_DIR` still works.
- **Recovery:** five labs on the race-detector build. Each run's full output, peer logs included, is kept as evidence.
- **Disruption service:** lesson 05's lab, crash and duplicate included.
- **Negative controls:** each line names the bug and the message that caught it. The Go controls use `go build -overlay`, which compiles a replacement file in place of yours without touching your workspace. The Rust control builds a copy of the crate.
- **Benchmarks:** lesson 06's `bench` on the release build, with the targets asserted. Compare these numbers with your lesson 06 runs, not with the ones above.

`run.sh WORKSPACE replay` runs everything except the benchmarks; it's what the Blueprint's own CI runs, on a shared machine where timings mean nothing. Set `RES_EVIDENCE_DIR` to keep every lab's full output.

### Step 5: Make a control pass, on purpose

Prove to yourself that the controls work. In `TestOpsNeedsTheToken`, delete the `t.Errorf` line, leaving the `if w.Code != http.StatusForbidden` block empty. Your code is still correct, so every test passes. Run the controls:

~~~bash
bash "$BLUEPRINT_ROOT/3-tracks/storage-engines/07-capstone-reservation-engine/gate/run.sh" "$PWD" controls
~~~

~~~text
== negative controls
negative control: wall clock in apply -> two replicas applied the same log and disagree
negative control: restore without verify -> a corrupted checkpoint was restored
negative control: client settles its own payment -> accepted true, want false
ok  	switchyard/metad/internal/metad
gate: the 'ops without the token' control passed; it must fail
~~~

With the check gone, nothing notices a missing token any more, so the control passes and the gate fails on it. Put the check back.

### Step 6: Compare your design with what you built

Open the `DESIGN.md` you wrote before lesson 01 and fill in its **What changed** section, as [Write the design before you build](../../../design-docs.md#after-the-gate-what-changed) describes:

- Each prediction next to what you measured, and the file in `results/` that shows it. Did you expect writes to be limited by the disk? By how much did group commit move them on your machine?
- Each place where the lessons' design differs from yours, and which you'd choose now. The six questions in lesson 00 are a good checklist: the clock in the entry, receipts, checkpoint files, the leader-only payment driver, commit-after-handle, and your bottleneck.
- Each risk you named, and whether it happened.

The export refuses to package your project without that section.

### Step 7: Export, and check the package on its own

Run the gate with `RES_EVIDENCE_DIR="$PWD/results"`, then write `results/README.md` with your own numbers: the recovery outcomes, the closure's handling time, and the benchmark lines with entries per save, each linked to its raw file. Then package it:

~~~bash
bash "$BLUEPRINT_ROOT/3-tracks/storage-engines/07-capstone-reservation-engine/gate/export.sh" "$PWD" results ~/switchyard-reservations.tar.gz
~~~

It prints `wrote` and the archive's path. The archive holds the Go and Rust source with their lockfiles, the lab with the Core 07 harness copied beside it, the gate script, `README.md`, `ADR.md`, `DESIGN.md`, and your `results/` as `evidence/`. The helper refuses the Blueprint's reference evidence, a results directory without a README, and a `DESIGN.md` without **What changed**.

Now check that it stands alone. Expand it in an empty directory, with `BLUEPRINT_ROOT` unset so nothing can reach back into the checkout, and run the recovery labs there:

~~~bash
mkdir /tmp/review && tar -xzf ~/switchyard-reservations.tar.gz -C /tmp/review
cd /tmp/review/switchyard-reservations
env -u BLUEPRINT_ROOT bash gate/run.sh . recovery
~~~

~~~text
== build and test
== recovery
checkpoint 320: identical on all three peers {'inventory.json': '463ca6fef7d08915', 'orders.json': '2a4f05a55580dd84'}
every charge without a leader change came only from leader 3
partition: cut-off peer 1 answered the write with 409 and searched at applied 597, then 597
no held orders, no open payments; captured 228250.00 = owed by tickets; all three peers at applied 1690
partition: cut-off peer 3 answered the write with 409 and searched at applied 279, then 279
gate: recovery passed
~~~

That's what a reviewer will see.

### Step 8: Write down what the gate doesn't show

In `results/README.md`, write three or four sentences on what this project does **not** prove:

- One Raft group holds every flight. A real system shards inventory by flight or date, and a trip across two shards needs a cross-shard transaction like [Storage 02 lesson 09](../../02-consensus-in-depth/lessons/09-recover-a-cross-shard-transfer.md)'s.
- The three peers share one machine and one disk. A partition is a proxy dropping messages, not a cut cable, and fsync costs are one laptop's.
- Writing a checkpoint blocks the event loop for about 100 ms every 512 entries.
- Twenty orders in the Dubai closure had no flight within 12 hours that took them whole. The service reports them, but nothing hands them to anyone.

## Check it

- [ ] `gate: all passed`, with eleven `negative control:` lines above it and every benchmark target met
- [ ] With the check in `TestOpsNeedsTheToken` removed, the gate fails on the "ops without the token" control
- [ ] `DESIGN.md` has its **What changed** section, with your own numbers
- [ ] The exported archive's `recovery` check passes in an empty directory with `BLUEPRINT_ROOT` unset

## If it goes wrong

| Symptom | Likely cause | Fix |
|---|---|---|
| `gate: expected the lesson's code in …` | Your code differs from the lesson's at the line a control changes | Make that line match the lesson, then rerun |
| `the … control passed; it must fail` | The named test or lab no longer catches that bug | Compare it with the lesson's version |
| `the … control failed without: …` | The control failed, but for another reason, such as a build error in the overlay | Read the 40 lines the gate prints above it |
| A benchmark target fails | A busy machine, or a real regression | Close what's running and rerun `bench`; if it still fails, compare entries per save with lesson 06 |
| `docker: ... port is already allocated` | A Kafka left over from an interrupted run | `docker rm -f res-lab-kafka` |
| The archive's gate can't import `verify` | `lab/verify.py` is missing from the export | Export with the current `export.sh`; check the lab looks beside itself first |
| `add DESIGN.md ...` from the export | No `## What changed` heading in `DESIGN.md` | Step 6 |
