# 07 Package it and run the gate

> Stream processor capstone · Time: ~5 h · Builds on: 06

## The problem

44 tests, 19 chaos runs, and every one of them green. Then somebody replaces a broken disk.

It's a routine job. Broker 1 is stopped, gets an empty disk, and starts again, all within a second. The other two brokers have all the records, and broker 1 should copy them. The harness has a mode for this now:

<!-- edit: lab/streams.py -->
~~~python
import collections
import hashlib
import json
~~~

Replace it with:

~~~python
import collections
import contextlib
import hashlib
import http.client
import json
~~~

<!-- edit: lab/streams.py -->
~~~python
import re
import signal
~~~

Replace it with:

~~~python
import re
import shutil
import signal
~~~

<!-- edit: lab/streams.py -->
~~~python

sys.path.insert(0, str(Path(os.environ["BLUEPRINT_ROOT"]) / "2-core/07-distributed-systems-fundamentals/gate"))
from verify import Cluster, Proxy  # noqa: E402
~~~

Replace it with:

~~~python

# An exported project has verify.py beside this file. A workspace finds it in the Core 07 gate.
if not (Path(__file__).parent / "verify.py").exists():
    sys.path.insert(0, str(Path(os.environ["BLUEPRINT_ROOT"]) / "2-core/07-distributed-systems-fundamentals/gate"))
from verify import Cluster, Proxy  # noqa: E402
~~~

<!-- edit: lab/streams.py -->
~~~python
    def __exit__(self, *error):
        for broker in self.brokers:
~~~

Replace it with:

~~~python
    def __exit__(self, *error):
        if any(error):
            print("the metadata group says:", json.dumps(self.view()))
            for broker in self.brokers:
                print(f"broker {broker.number}:", "".join(broker.complaints().splitlines(True)[-5:]))
        for broker in self.brokers:
~~~

<!-- edit: lab/streams.py -->
~~~python
        for peer in self.metad.ids:
            status, body = self.metad.command(peer, "streams", "streams", json.dumps({"kind": "look"}))
            if status == 200:
                return body["streams"]
        return {"partitions": None}
~~~

Replace it with:

~~~python
        for peer in self.metad.ids:
            with contextlib.suppress(OSError, http.client.HTTPException):  # That one is dead.
                status, body = self.metad.command(peer, "streams", "streams", json.dumps({"kind": "look"}))
                if status == 200:
                    return body["streams"]
        return {"partitions": None}
~~~

<!-- edit: lab/streams.py -->
~~~python

        def kill_peer(peer, rest):
~~~

Replace it with:

~~~python

        def new_disk(broker, rest):
            # Only if all three have everything. Whoever loses a second disk before the first
            # one is full again has lost more than three copies can stand.
            lists = [p["in_sync"] for p in cluster.view()["partitions"] or [{"in_sync": []}]]
            if any(len(copies) < 3 for copies in lists):
                return None
            broker.kill()
            broker.dir.rename(work / f"old-disk-{time.monotonic_ns()}")
            broker.start()
            return rest, lambda: None

        def kill_peer(peer, rest):
~~~

<!-- edit: lab/streams.py -->
~~~python
                    del busy[victim]
            kind = rng.choice(["kill", "freeze", "cut off", "kill a peer", "fire", "freeze a meter"])
            rest, number = rng.uniform(0.3, 3), rng.randint(1, 3)
~~~

Replace it with:

~~~python
                    del busy[victim]
            kind = rng.choice(["kill", "freeze", "cut off", "new disk", "kill a peer", "fire", "freeze a meter"])
            rest, number = rng.uniform(0.3, 3), rng.randint(1, 3)
~~~

<!-- edit: lab/streams.py -->
~~~python
                continue
            wait, heal = {
                "kill": lambda: kill_broker(broker, rest),
                "freeze": lambda: freeze(broker.process, rest),
                "cut off": lambda: cut_off(broker, rest),
                "kill a peer": lambda: kill_peer(number, rest),
~~~

Replace it with:

~~~python
                continue
            fault = {
                "kill": lambda: kill_broker(broker, rest),
                "freeze": lambda: freeze(broker.process, rest),
                "cut off": lambda: cut_off(broker, rest),
                "new disk": lambda: new_disk(broker, rest),
                "kill a peer": lambda: kill_peer(number, rest),
~~~

<!-- edit: lab/streams.py -->
~~~python
            }[kind]()
            busy[victim] = time.monotonic() + wait, heal
            counts[kind] += 1
        for _, heal in busy.values():
~~~

Replace it with:

~~~python
            }[kind]()
            if fault:
                wait, heal = fault
                busy[victim] = time.monotonic() + wait, heal
                counts[kind] += 1
        for _, heal in busy.values():
~~~

<!-- edit: lab/streams.py -->
~~~python
        check_bill(dict(line.split() for _, line in reports.lines), totals(cluster, everyone, 3))
~~~

Replace it with:

~~~python
        check_bill(dict(line.split() for _, line in reports.lines), totals(cluster, everyone, 3))


def swap(work, port):
    """A broker's disk is replaced, and it's back before anyone has missed it."""
    with Streams(work, port) as cluster:
        everyone = ",".join(broker.address for broker in cluster.brokers)
        ask(None, "put", lines=["ada=1", "ben=2", "cat=3"], at=everyone)
        for broker in cluster.brokers:
            print(f"broker {broker.number} has {dump_running(work, broker)} records")
        victim = cluster.leader()
        print(f"== broker {victim.number} gets a new disk")
        victim.kill()
        victim.dir.rename(work / "old-disk")
        victim.start()
        time.sleep(2.5)
        cluster.show()
        counts = [dump_running(work, broker) for broker in cluster.brokers]
        for broker, count in zip(cluster.brokers, counts):
            print(f"broker {broker.number} has {count} records")
        assert counts == [3, 3, 3], "promised records are gone"


def dump_running(work, broker):
    """Counts the batches in a broker's files while it runs, in a copy."""
    copy = Path(tempfile.mkdtemp(dir=work))
    for path in (broker.dir / "0").glob("*.log"):
        shutil.copy(path, copy)
    result = subprocess.run([BIN / "dump", copy], capture_output=True, text=True, check=True)
    return len(result.stdout.splitlines()) - 2
~~~

<!-- edit: lab/streams.py -->
~~~python
            {"leaders": leaders, "clients": clients, "meters": meters, "chaos": chaos,
             "syncs": syncs, "bench": bench, "kafka": kafka}[mode](Path(work), port)
        finally:
~~~

Replace it with:

~~~python
            {"leaders": leaders, "clients": clients, "meters": meters, "chaos": chaos,
             "syncs": syncs, "swap": swap, "bench": bench, "kafka": kafka}[mode](Path(work), port)
        finally:
~~~

~~~bash
python3 -B lab/streams.py swap
~~~

~~~text
broker 1 has 3 records
broker 2 has 3 records
broker 3 has 3 records
== broker 1 gets a new disk
partition 0: leader 1, epoch 2, in sync [1, 2, 3]
broker 1 has 0 records
broker 2 has 0 records
broker 3 has 0 records
AssertionError: promised records are gone
~~~

One new disk, and **all three copies are empty**. Every record that was ever promised is gone, from three disks, two of which were perfectly healthy. And the controller reports `in sync [1, 2, 3]`.

Every part did what its lesson says. Follow them, and find the step that should never have happened, before you open the answer.

<details>
<summary>Answer</summary>

Broker 1 came back within its session, so nobody had missed it. The controller saw a new start number, and gave its partitions a new epoch, as lesson 02 decided. But it was still the leader. It had no records, and an empty log is a perfectly valid log. The followers heard of the new epoch, and asked: "Where did epoch 1 end in yours?" It answered truthfully: at 0. So they cut their logs at 0.

`greet` already knew that something was lost: "it may have lost what it hadn't synced". It thought of the last few milliseconds, and not of everything.

Being on the list means "has everything that was promised". After a restart, nobody knows whether that's still true. So the broker has to prove it again, like any other copy that wants to join.

</details>

Why had 19 chaos runs not found it? They restarted brokers dozens of times. But each one came back with its own disk, because nobody had thought of another possibility. A random test chooses from *your* list of faults.

## The mental model

~~~text
 your workspace ──▶ Go and Rust tests                        does each part work?
                ──▶ six labs on real processes               do they work together, on a bad day?
                ──▶ 11 copies, one bug in each ──▶ must FAIL would you notice if they didn't?
 your results   ──▶ an archive that runs without this course what will others see?
~~~

## The pattern

**After an incident, fix three things.** The bug. The test that would have found it. And the *kind* of test that would find its relatives. Here that's the rule in `greet`, a test for that rule, and one more fault for the chaos.

## Build it

### Step 1: Trust nobody who starts again

<!-- edit: internal/streams/state.go -->
~~~go
// greet notes that a broker is alive. If it was started again since we last
// heard from it, it may have lost what it hadn't synced, even if that took only
// a moment. So whatever it leads gets a new epoch, and its followers compare
// their logs with its own again.
func (s *State) greet(r Request) {
~~~

Replace it with:

~~~go
// greet notes that a broker is alive. If it was started again since we last
// heard from it, we don't know what it still has: it may have lost what it
// hadn't synced, or its whole disk. So it's off every list until it has caught
// up, even if it was away for only a moment, and somebody else leads.
func (s *State) greet(r Request) {
~~~

<!-- edit: internal/streams/state.go -->
~~~go
	for n := range s.Partitions {
		if p := &s.Partitions[n]; p.Leader == r.Broker {
			p.Epoch++
		}
~~~

Replace it with:

~~~go
	for n := range s.Partitions {
		p := &s.Partitions[n]
		var others []int
		for _, id := range p.InSync {
			if id != r.Broker && s.Brokers[id].Alive {
				others = append(others, id)
			}
		}
		switch {
		case !slices.Contains(p.InSync, r.Broker):
		case len(others) == 0:
			// It's the only one that can have everything. We have to believe it.
			p.Epoch++
		default:
			p.InSync = slices.DeleteFunc(p.InSync, func(id int) bool { return id == r.Broker })
			p.Version++
			if p.Leader == r.Broker {
				p.Leader = s.choose(others)
				p.Epoch++
			}
		}
~~~

A broker with a new start number is off every list, and somebody else leads. It comes back as every copy does: when it has everything. That takes well under a second if its disk is still there.

One case is left, and it has no good answer. If the broker is the *only* one in sync, it leads again, whatever its disk looks like. Nobody else is known to have everything. What would you want a real system to do here?

<details>
<summary>Answer</summary>

Stop, and ask a person. Kafka takes this path by default: without a copy in sync, a partition stays down until one comes back, or an operator decides to go on with what's there. Yours can't tell an empty disk from a new partition. It could, if a broker reported in its beat which partitions it has on disk, and how long each one is.

</details>

<!-- edit: internal/streams/state_test.go -->
~~~go

func TestARestartedLeaderGetsANewEpoch(t *testing.T) {
	s := New()
	beat(s, 1000, 1, 2, 3)
	s.Apply(1100, Request{Kind: "beat", Broker: 1, Boot: 7})
	if p := s.Partitions[0]; p.Leader != 1 || p.Epoch != 2 {
		t.Fatalf("broker 1 leads as if nothing had happened: %+v", p)
	}
	if s.Partitions[1].Epoch != 1 {
		t.Fatal("it doesn't lead partition 1")
	}
~~~

Replace it with:

~~~go

func TestWhoeverStartsAgainHasToProveWhatItHas(t *testing.T) {
	s := New()
	beat(s, 1000, 1, 2, 3)
	s.Apply(1001, Request{Kind: "beat", Broker: 1, Boot: 7}) // back after a millisecond
	for n, leader := range []int{2, 2, 3} {
		if p := s.Partitions[n]; p.Leader != leader || !slices.Equal(p.InSync, []int{2, 3}) {
			t.Fatalf("partition %d trusts broker 1 as before: %+v", n, p)
		}
	}
	if s.Partitions[0].Epoch != 2 || s.Partitions[1].Epoch != 1 {
		t.Fatalf("only partition 0 has a new leader: %+v", s.Partitions)
	}
	// If nobody else is in sync, there's no choice. But its followers must compare again.
	s.Partitions[1].InSync = []int{2}
	s.Apply(1002, Request{Kind: "beat", Broker: 2, Boot: 8})
	if p := s.Partitions[1]; p.Leader != 2 || p.Epoch != 2 {
		t.Fatalf("broker 2 is the only one that can lead: %+v", p)
	}
~~~

~~~bash
go test ./internal/streams
go build -o bin/metad ./cmd/metad
python3 -B lab/streams.py swap
~~~

<!-- run: go vet ./... && go test -count=1 ./internal/streams && go build -o bin/metad ./cmd/metad && METAD=$PWD/bin/metad METAD_WAL_WRITER=$PWD/klog/target/debug/metad-wal python3 -B lab/streams.py swap | tail -1 | grep -q "broker 3 has 3 records" -->

~~~text
broker 1 has 3 records
broker 2 has 3 records
broker 3 has 3 records
== broker 1 gets a new disk
partition 0: leader 3, epoch 2, in sync [1, 2, 3]
broker 1 has 3 records
broker 2 has 3 records
broker 3 has 3 records
~~~

The same list as before, but this time it's true.

The edit in the harness has also put `new disk` into the chaos. It's only allowed while all copies are in sync: whoever loses a second disk before the first one is full again has lost more than three copies can stand. With the old controller, both seeds that the reference tried ended with a wrong bill. With the new one, all of them were right.

### Step 2: Say what it is

The README is the first file that a reviewer opens:

<!-- file: README.md -->
~~~~markdown
# Switchyard stream processor

A log on three brokers and a processor that turns usage reports into hourly bills. The brokers are in Rust: each partition has a leader and two copies, and a record is promised when it's on the disk of every copy in sync. A Go Raft group decides who leads and which copies are in sync. Meters share the partitions, keep their state in a replicated log, and tell each total exactly once, whichever of them dies. [Design and what changed](DESIGN.md)

Build on Linux with Go 1.26.6+, Rust 1.89+, Python 3.11+ and strace 5.3+. The first build fetches pinned dependencies. The brokers listen on 127.0.0.1 only. There's no login and no encryption.

Run the whole gate:

~~~bash
export STREAMS_EVIDENCE_DIR="$PWD/results"
bash gate/run.sh "$PWD"
~~~

Pass `tests`, `labs` or `controls` after the workspace to run one part. `kafka` runs the same load against three brokers of `apache/kafka:4.1.0` in Docker.

| Lab mode | What it shows |
|---|---|
| `leaders` | A leader dies with a record that nobody else has. Another one takes over, and the old one gives up its own past |
| `clients` | A producer and two workers go on while two leaders are killed |
| `swap` | A broker comes back at once with an empty disk, and gets everything from the others |
| `meters` | A frozen meter, a dead broker, a dead meter, and a right bill |
| `chaos` | Random faults from a seed (`SEED`, `SECONDS`), then equal copies and a right bill |
| `syncs` | When each broker syncs a batch, drawn from a system call trace |
| `bench`, `kafka` | Records per second and waiting times, ours and Kafka's |

Run one by hand, after building what the gate builds:

~~~bash
export METAD=$PWD/bin/metad METAD_WAL_WRITER=$PWD/klog/target/debug/metad-wal
python3 -B lab/streams.py leaders
~~~

| Program | Use |
|---|---|
| `cmd/metad` | A peer of the metadata group |
| `logd` | A broker |
| `logc` | Writes, reads, joins a group, shows how far a group is |
| `meter` | Turns reports into bills. Start as many as you like |
| `dump` | Shows what's in a partition's files |

Measurements from the machine this ran on are in [`evidence/`](evidence/README.md).
~~~~

<!-- file: .gitignore -->
~~~text
target/
bin/
__pycache__/
/results/
*.sock
~~~

### Step 3: Run the gate

~~~bash
bash "$BLUEPRINT_ROOT/3-tracks/storage-engines/09-capstone-stream-processor/gate/run.sh" "$PWD"
~~~

<!-- run: bash "$BLUEPRINT_ROOT/3-tracks/storage-engines/09-capstone-stream-processor/gate/run.sh" "$PWD" -->

~~~text
== build
== tests
ok  	switchyard/metad/internal/cluster	3.118s
ok  	switchyard/metad/internal/metad	1.078s
ok  	switchyard/metad/internal/raft	1.089s
ok  	switchyard/metad/internal/ring	1.224s
ok  	switchyard/metad/internal/sim	3.294s
ok  	switchyard/metad/internal/simnet	1.037s
ok  	switchyard/metad/internal/streams	1.338s
ok  	switchyard/metad/internal/wal	1.269s
test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 1.41s
test result: ok. 5 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 2.57s
test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 3.06s
test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 2.63s
test result: ok. 5 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 6.04s
test result: ok. 8 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 4.76s
test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 4.26s
test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 3.65s
test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.91s
test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.24s
test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.32s
== labs: three metadata peers and three brokers each
  leaders: broker 1: partition 0: takes back 2 to 2
  clients: 400 records sent, 400 different offsets, longest pause 1.6 s
  clients: 400 records done, 1 of them twice, 1 commits too late
  swap: partition 0: leader 3, epoch 2, in sync [1, 2, 3]
  meters: 140 totals told, 140 expected, 0 wrong
  chaos: 14 changes of leaders, 2 meters hired, all copies equal
  chaos: 140 totals told, 140 expected, 0 wrong
  syncs: in 15 of 15 batches, a copy began before the leader was done
== negative controls
negative control: cut but not forgotten -> a_cut_log_is_as_if_the_rest_had_never_been_there --- FAILED
negative control: on the list too early -> copy 2 doesn't have 5 to 9
negative control: sent counts as saved -> sent isn't saved
negative control: pasts never compared -> waited too long: the logs to be the same
negative control: owners forgotten -> somebody lost a place
negative control: a copy answers readers -> still reads from a broker that only copies
negative control: a stuck coordinator blames others -> a_coordinator_that_was_stuck_blames_nobody --- FAILED
negative control: a late change accepted -> brought a dead copy back
negative control: old owners not refused -> the old owner wrote a checkpoint
negative control: a new disk trusted -> trusts broker 1 as before
negative control: the leader's own disk ignored -> promised what the leader itself could lose
negative control: the first answer believed -> the other copies don't have it yet
stream processor gate: all pass
~~~

Don't close the lid of your laptop while it runs. The reference's first run failed in the chaos lab, with `waited too long`. Its machine had gone to sleep in the middle for four hours, and then a limit of ten seconds was long over. That's easy to say afterwards. Before believing it, the same seed ran four more times.

Twelve bugs from seven lessons:

| Control | From | A customer would notice |
|---|---|---|
| Sent counts as saved | 01 | A confirmed record is missing after a crash |
| Pasts never compared | 02 | Two answers to the same question, depending on who leads |
| Cut but not forgotten | 02 | A record that's sent again is confirmed, and isn't there |
| On the list too early | 02 | Records missing after the *second* crash |
| A late change accepted | 02 | The same |
| The first answer believed | 03 | Writing fails, although two brokers are fine |
| A copy answers readers | 03 | A worker stands still for ever, and no program reports an error |
| Owners forgotten | 03 | All workers start over at each change |
| A stuck coordinator blames others | 03 | The same, on busy days only |
| Old owners not refused | 04 | A wrong bill |
| The leader's own disk ignored | 06 | A confirmed record is missing after a power cut |
| A new disk trusted | 07 | Everything is gone |

### Step 4: Compare your design with what you built

Open the `DESIGN.md` that you wrote before lesson 01, and fill in its **What changed** section, as [Write the design before you build](../../../design-docs.md#after-the-gate-what-changed) describes:

- Each prediction next to what you measured. Did you expect the disk to be the limit? Did you see that two disks were waiting for each other?
- Each place where these lessons decided differently, and which you'd choose now. The six questions in lesson 00 are a good list.
- The disk. Does your design say what happens when a broker comes back empty? If it does, you were ahead of the reference.

### Step 5: Pack it, and open it somewhere else

Run the gate with `STREAMS_EVIDENCE_DIR="$PWD/results"`. Write `results/README.md` with your own numbers: the machine, before and after lesson 06, and Kafka with both promises. Then:

~~~bash
bash "$BLUEPRINT_ROOT/3-tracks/storage-engines/09-capstone-stream-processor/gate/export.sh" "$PWD" results ~/switchyard-streams.tar.gz
mkdir /tmp/review && tar -xzf ~/switchyard-streams.tar.gz -C /tmp/review
cd /tmp/review/switchyard-streams
env -u BLUEPRINT_ROOT bash gate/run.sh . labs
~~~

`BLUEPRINT_ROOT` is unset, so nothing can reach back into this course. That's what a reviewer will see:

~~~text
== build
== labs: three metadata peers and three brokers each
  leaders: broker 1: partition 0: takes back 2 to 2
  clients: 400 records sent, 400 different offsets, longest pause 1.7 s
  clients: 400 records done, 1 of them twice, 1 commits too late
  swap: partition 0: leader 3, epoch 2, in sync [1, 2, 3]
  meters: 140 totals told, 140 expected, 0 wrong
  chaos: 14 changes of leaders, 2 meters hired, all copies equal
  chaos: 140 totals told, 140 expected, 0 wrong
  syncs: in 15 of 15 batches, a copy began before the leader was done
stream processor gate: labs pass
~~~

### Step 6: Write down what it doesn't show

In `results/README.md`, in three or four sentences:

- Everything ran on **one machine with one disk**. No network was slow, and no cable was cut in only one direction.
- **The power was never cut.** Processes were killed, and what they had written survived in the kernel's memory.
- **There's no security.** Whoever reaches a broker can read and write everything.
- **Nothing was ever cleaned.** The state and the positions grow without an end.

A project that says what it doesn't show is one that a reviewer can trust about the rest.

## Check it

- The last line is `stream processor gate: all pass`, with twelve `negative control:` lines above it.
- `lab/streams.py swap` ends with three records on every broker.
- The exported archive passes `labs` with `BLUEPRINT_ROOT` unset.
- `DESIGN.md` has its **What changed**, and `results/README.md` says what isn't shown.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `expected the lesson's code in …` | Your code differs at a place where the gate plants a bug. Look at that place, and decide which one is right |
| `Address already in use` | The labs use ports from 7841 to 7893. `ss -ltnp` shows who has them |
| `a new leader took longer than 5 s` | The machine is very busy, or was asleep. Run the labs alone |
| The chaos lab fails | Read what the harness prints: the controller's view, and the last lines of each broker. Then run the same seed again, a few times |
| `add DESIGN.md …` from the export | Its heading must be exactly `## What changed` |

You've built a log, a consensus group around it, and a processor that can be killed at any moment and still sends the right bill. Not many people who use Kafka every day could say why each part is there. You can.

Back to the [capstone](../README.md), or on to its [exercises](../exercises.md).
