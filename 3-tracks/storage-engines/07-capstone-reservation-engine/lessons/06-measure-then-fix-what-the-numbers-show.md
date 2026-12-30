# 06 Measure, then fix what the numbers show

> Reservation engine capstone · Week 3 · Builds on: lesson 05

## The problem

Every lab so far checks that the engine is *right*. None says whether it's fast enough, and you can't set a target until you've measured. A number on its own doesn't tell you much either. "67 writes a second" doesn't say whether the disk, the network, a lock or the code is the limit, or whether more clients would help.

So a benchmark needs three things: a tool that drives the real system, a setup that measures the system and not the instruments, and **counters that explain the numbers**. The last is the one people skip, and it's the one that tells you what to fix.

## The mental model

**In a replicated log, a write costs at least one durable save on the leader and on a majority.** The entry has to be on disk, fsynced, before the peer may acknowledge it: that's what lets an acknowledged write survive a crash. An fsync is slow, milliseconds on most disks, and it doesn't care much whether it flushes one entry or fifty.

That gives two predictions you can test:

- **One client:** each write waits for the leader's save, the trip to a follower, the follower's save and the trip back. About two fsyncs in series, plus overheads. More speed has to come from a faster disk.
- **Many clients:** if the peer saves one entry per fsync, throughput stops growing at roughly one entry per fsync, however many clients you add. If it saves every entry that's waiting in one fsync, **group commit**, throughput grows with clients until something else runs out.

The counter that tells the two apart is **entries per save**. 1.0 under heavy load means no batching.

## The pattern

**Measure, explain, change one thing, measure again.** Measure without the race detector, with release builds, with nothing between the peers but their sockets. Record a counter beside every number that says *why*. Change one thing and run the same benchmark in the same session: timings on a laptop drift between sessions, so compare runs that were made together, never against last week's numbers.

## Build it

### Step 1: Count saves

Add two counters to the status every peer reports: `Saves`, the WAL saves that carried entries, and `Saved`, the entries they carried. Their ratio over an interval is entries per save.

<details>
<summary>Implementation</summary>

In `internal/metad/runtime.go`:

<!-- edit: internal/metad/runtime.go -->
~~~go
	Role                                raft.Role
}
~~~

Replace it with:

~~~go
	Role                                raft.Role
	// WAL saves that carried entries, and the entries they carried: the
	// ratio is how well group commit is working.
	Saves, Saved int
}
~~~

<!-- edit: internal/metad/runtime.go -->
~~~go
		}
		if installed != nil {
~~~

Replace it with:

~~~go
		}
		if n := len(ready.Save.Entries); n > 0 {
			status.Saves++
			status.Saved += n
		}
		if installed != nil {
~~~

</details>

### Step 2: Write the benchmark tool

`resbench` has two jobs:

- `search` asks one peer for trips between airports drawn from a seeded generator, from `-clients` goroutines at once.
- `hold` runs offer, hold, cancel cycles on one leg. Every cycle is three writes through the log, and the cancel gives the seat back, so the leg never sells out however long it runs.

It prints the rate and the p50, p99 and maximum time per request.

<details>
<summary>Implementation</summary>

Create `cmd/resbench/main.go`:

<!-- file: cmd/resbench/main.go -->
~~~go
// Command resbench measures a running reservation group.
//
//	resbench -peers A,B,C search [-peer 2] [-clients 8] [-n 4000]
//	resbench -peers A,B,C hold -leg F0003 [-clients 8] [-n 400]
//
// search asks one peer for trips between seeded airports. hold runs
// offer, hold, cancel cycles on one leg, so seats come back and the leg
// never sells out: every cycle is three writes through the log.
package main

import (
	"errors"
	"flag"
	"fmt"
	"math/rand/v2"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"switchyard/metad/internal/orders"
	"switchyard/metad/internal/resclient"
	"switchyard/metad/internal/resv"
	"switchyard/metad/internal/schedule"
)

func run() error {
	peers := flag.String("peers", "", "comma-separated peer sockets")
	peer := flag.Int("peer", 1, "search: the peer to ask")
	clients := flag.Int("clients", 8, "requests in flight at once")
	n := flag.Int("n", 4000, "requests (search) or cycles (hold) in all")
	leg := flag.String("leg", "", "hold: the leg to hold seats on")
	flag.Parse()
	if *peers == "" || flag.NArg() != 1 {
		return errors.New("usage: resbench -peers A,B,C search|hold")
	}
	g := resclient.Connect(strings.Split(*peers, ","))
	var job func(worker, i int) error
	switch flag.Arg(0) {
	case "search":
		codes := schedule.Airports
		job = func(worker, i int) error {
			rng := rand.New(rand.NewPCG(uint64(worker), uint64(i)))
			a, b := rng.IntN(len(codes)), rng.IntN(len(codes)-1)
			if b >= a {
				b++ // never from an airport to itself
			}
			q := url.Values{"from": {codes[a].Code}, "to": {codes[b].Code}, "after": {fmt.Sprint(rng.IntN(1440))}, "window": {"720"}}
			code, _, err := g.Do(*peer, "GET", "/search?"+q.Encode(), nil)
			if err == nil && code != http.StatusOK {
				err = fmt.Errorf("search answered %d", code)
			}
			return err
		}
	case "hold":
		if *leg == "" {
			return errors.New("hold needs -leg")
		}
		job = func(worker, i int) error {
			id := fmt.Sprintf("bench-%d-%d-%d", os.Getpid(), worker, i)
			offer, err := g.Send(resv.Request{Kind: "offer", ID: id + "-offer", Pax: 1,
				Segments: []orders.Segment{{Leg: *leg, Class: "Y"}}})
			if err != nil {
				return err
			}
			for _, kind := range []string{"hold", "cancel"} {
				reply, err := g.Send(resv.Request{Kind: kind, ID: id + "-" + kind, Order: offer.Order.ID})
				if err != nil {
					return err
				}
				if reply.Error != "" {
					return fmt.Errorf("%s: %s", kind, reply.Error)
				}
			}
			return nil
		}
	default:
		return fmt.Errorf("unknown command %q", flag.Arg(0))
	}

	var mu sync.Mutex
	var took []time.Duration
	var failed error
	work := make(chan int)
	var wg sync.WaitGroup
	start := time.Now()
	for w := range *clients {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range work {
				t := time.Now()
				err := job(w, i)
				mu.Lock()
				took = append(took, time.Since(t))
				if err != nil && failed == nil {
					failed = err
				}
				mu.Unlock()
			}
		}()
	}
	for i := range *n {
		work <- i
	}
	close(work)
	wg.Wait()
	elapsed := time.Since(start)
	if failed != nil {
		return failed
	}
	slices.Sort(took)
	pct := func(p float64) time.Duration { return took[int(p*float64(len(took)-1))].Round(10 * time.Microsecond) }
	what := "searches"
	if flag.Arg(0) == "hold" {
		what = "offer+hold+cancel cycles"
	}
	fmt.Printf("%d %s, %d clients: %.0f/s, p50 %v, p99 %v, max %v\n",
		len(took), what, *clients, float64(len(took))/elapsed.Seconds(), pct(0.50), pct(0.99), took[len(took)-1].Round(time.Millisecond))
	return nil
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "resbench:", err)
		os.Exit(1)
	}
}
~~~

</details>

### Step 3: Add a benchmark mode to the lab

The lab's usual cluster sends Raft messages through a Python proxy so it can cut links. That proxy would be part of every number, so `DirectCluster` points the peers straight at each other's sockets. It also snapshots every 512 entries instead of 64, closer to what you'd run.

Mode `bench` seeds 1,200 trips, then measures:

1. Search on the leader, then on a follower, 8 clients, 8,000 searches each.
2. Hold cycles on F0003 with 1, 8 and 32 clients, reading `Saves` and `Saved` from the leader before and after each run.
3. Hold cycles with one follower stopped; then restart it and time how long it takes to catch up, and count the checkpoints it fetched and installed over its life, from its log.
4. The size and time of the leader's last checkpoint.
5. Lesson 05's Dubai closure, handled by the service.

<details>
<summary>Implementation</summary>

In `lab/reservations.py`:

<!-- edit: lab/reservations.py -->
~~~python

def main(mode, metad, writer, inv, timetable):
~~~

Replace it with:

~~~python

class DirectCluster(ReservationCluster):
    """Peers send Raft messages straight to each other's sockets, with no lab
    proxy in the way: what a benchmark should measure."""

    def args(self, peer, wal=None):
        a = super().args(peer, wal)
        a[a.index("-peers") + 1] = ",".join(str(self.sock(i)) for i in self.ids)
        return a


def resbench(cluster, *args):
    socks = ",".join(str(cluster.sock(p)) for p in cluster.ids)
    done = subprocess.run([os.environ["RESBENCH"], "-peers", socks, *args], capture_output=True, text=True, timeout=300)
    assert done.returncode == 0, done.stderr
    return done.stdout.strip()


def bench(cluster, kafka):
    """Search, hold, install and rebook, measured on one machine."""
    print(ok(service(cluster, kafka, "seed", flags=("-orders", "1200"))))
    leader = cluster.leader()["ID"]
    follower = leader % 3 + 1
    for name, peer in (("leader", leader), ("follower", follower)):
        print(f"search on the {name}:", resbench(cluster, "-peer", str(peer), "-clients", "8", "-n", "8000", "search"))
    for clients, n in ((1, 200), (8, 800), (32, 1600)):
        before = cluster.status(leader)
        out = resbench(cluster, "-leg", "F0003", "-clients", str(clients), "-n", str(n), "hold")
        after = cluster.status(leader)
        per_save = (after["Saved"] - before["Saved"]) / max(after["Saves"] - before["Saves"], 1)
        print(f"hold on F0003: {out}; {per_save:.1f} entries per save")

    cluster.stop(follower)
    print(f"stopped follower {follower};", resbench(cluster, "-leg", "F0004", "-clients", "8", "-n", "400", "hold"))
    start = time.monotonic()
    cluster.start(follower)
    until(lambda: cluster.status(follower), "the follower to listen")
    agree(cluster)
    took = time.monotonic() - start
    log = cluster.log(follower)
    fetches = sum("fetched peer" in line for line in log.splitlines())
    installs = sum("installed peer" in line for line in log.splitlines())
    print(f"follower {follower} restarted and caught up in {took:.2f} s; "
          f"over its life it fetched {fetches} checkpoints and installed {installs}")
    for line in cluster.log(leader).splitlines():
        if "checkpoint peer" in line:
            last = line
    print("leader's last checkpoint:", last.split(" ", 2)[2])

    until(lambda: service(cluster, kafka, "init", wait="5s").returncode == 0, "Kafka to create the topic", timeout=60)
    print(ok(service(cluster, kafka, "publish", json.dumps(CLOSURE))))
    print("rebook:", ok(service(cluster, kafka, "run")))
    check_legs(cluster)


def main(mode, metad, writer, inv, timetable):
~~~

<!-- edit: lab/reservations.py -->
~~~python
        kafka = None
        if mode == "disrupt":
            os.environ["METAD_OPS_TOKEN"] = secrets.token_hex(16)  # the peers inherit it
~~~

Replace it with:

~~~python
        kafka = None
        if mode in ("disrupt", "bench"):
            os.environ["METAD_OPS_TOKEN"] = secrets.token_hex(16)  # the peers inherit it
~~~

<!-- edit: lab/reservations.py -->
~~~python
            ttl = "2s" if provider else "15m"
            with ReservationCluster(root, metad, writer, inv, timetable, hold_ttl=ttl,
                                    payments=provider and provider.sock) as cluster:
                replicate(cluster)
~~~

Replace it with:

~~~python
            ttl = "2s" if provider else "15m"
            kind, every = (DirectCluster, 512) if mode == "bench" else (ReservationCluster, 64)
            with kind(root, metad, writer, inv, timetable, hold_ttl=ttl, every=every,
                      payments=provider and provider.sock) as cluster:
                replicate(cluster)
~~~

<!-- edit: lab/reservations.py -->
~~~python
                    disruption(cluster, kafka)
        finally:
~~~

Replace it with:

~~~python
                    disruption(cluster, kafka)
                if mode == "bench":
                    bench(cluster, kafka)
        finally:
~~~

</details>

### Step 4: Measure

Build without the race detector, which slows Go code several times over, and build both Rust programs in release mode. The paths must be absolute, because each peer runs in its own directory:

~~~bash
cargo build --quiet --release --manifest-path klog/Cargo.toml --bin metad-wal
cargo build --quiet --release --manifest-path inventory/Cargo.toml --bin inv
go build -o bin/metad-fast ./cmd/metad
go build -o bin/resbench ./cmd/resbench
go build -o bin/disrupt ./cmd/disrupt
export RESBENCH=$PWD/bin/resbench DISRUPT=$PWD/bin/disrupt
python3 -B lab/reservations.py bench $PWD/bin/metad-fast $PWD/klog/target/release/metad-wal $PWD/inventory/target/release/inv day.csv
~~~

Close anything heavy first. On the machine these lessons were built on:

~~~text
loaded 274 legs
booked o1 through leader 1; the retried hold answered ticketed
ticketed 1186 two-leg orders (2936 pax); 14 refused by a class limit
search on the leader: 8000 searches, 8 clients: 6734/s, p50 800µs, p99 3.58ms, max 6ms
search on the follower: 8000 searches, 8 clients: 6644/s, p50 810µs, p99 3.75ms, max 9ms
hold on F0003: 200 offer+hold+cancel cycles, 1 clients: 41/s, p50 23.42ms, p99 38.75ms, max 80ms; 1.0 entries per save
hold on F0003: 800 offer+hold+cancel cycles, 8 clients: 51/s, p50 150.93ms, p99 229.93ms, max 266ms; 1.0 entries per save
hold on F0003: 1600 offer+hold+cancel cycles, 32 clients: 67/s, p50 477.4ms, p99 667.35ms, max 707ms; 1.0 entries per save
stopped follower 2; 400 offer+hold+cancel cycles, 8 clients: 27/s, p50 333.57ms, p99 538.14ms, max 586ms
follower 2 restarted and caught up in 0.30 s; over its life it fetched 181 checkpoints and installed 4
leader's last checkpoint: index=12801 bytes=493470+1383593 in=79.961ms
published ops-dxb-1 key=DXB partition=0 offset=0
rebook: ops-dxb-1: 15 flights late, 61 orders (149 pax) stranded; moved 41 orders (95 pax) in 1 rounds, 0 refused and replanned, 20 orders (54 pax) left without a seat; handled in 782ms, 4.538s after it was published
all 274 legs: ticketed + available = booking limit; 4201 orders
~~~

Before reading it, measure the one thing the model says matters, an fsync on your disk:

~~~bash
python3 - <<'EOF'
import os, time, tempfile
with tempfile.NamedTemporaryFile(dir=os.path.expanduser("~")) as f:
    took = []
    for _ in range(200):
        f.write(b"x" * 200); f.flush()
        t = time.perf_counter(); os.fsync(f.fileno()); took.append(time.perf_counter() - t)
took.sort()
print(f"200 fsyncs: p50 {took[100]*1000:.2f} ms, p99 {took[197]*1000:.2f} ms, max {took[-1]*1000:.2f} ms")
EOF
~~~

~~~text
200 fsyncs: p50 2.74 ms, p99 3.54 ms, max 6.25 ms
~~~

Now read the numbers against the model:

- **Search** runs at about the same rate on the leader and the follower. Searches never touch the log; they read the peer's own copy.
- **One client** does 41 cycles a second: 123 writes, about 8 ms each. That's two fsyncs in series, leader then follower, plus the pipes to the WAL writer and the inventory child. As predicted.
- **32 clients** do only 67 cycles, 201 writes a second, at **1.0 entries per save**. Thirty-two times the clients, not even twice the throughput, and every entry got an fsync of its own. The peers aren't batching.
- **Stopping a follower** makes it *worse*: 27 cycles a second. With two followers the leader commits on whichever answers first; with one, every write waits for that one's fsync.
- **The restarted follower fetched 181 checkpoints and installed 4.** Every fetch hashes 1.9 MB with SHA-256 to check it, inside the peer's event loop. 177 of those were wasted.

Two numbers to fix, then. Your numbers will differ; the ratios are what to look at.

### Step 5: Group commit

Look at the runtime's loop. Each turn takes *one* proposal or *one* message, steps Raft, saves, and sends. With 32 clients, 31 proposals wait in the channel while the save for the first one runs, then each gets its own turn and its own fsync.

Instead, after taking one, take everything else that's already waiting, up to 256, then save once. The save covers every entry those proposals and messages added. Split the proposal handling into `accept` and the message handling into `receive` so both paths can use them.

<details>
<summary>Implementation</summary>

In `internal/metad/runtime.go`:

<!-- edit: internal/metad/runtime.go -->
~~~go
	nextSnapshot := snapshot.Index + r.every
~~~

Replace it with:

~~~go
	nextSnapshot := snapshot.Index + r.every
	accept := func(p proposal) {
		switch {
		case p.ctx.Err() != nil:
		case len(pending) >= 128:
			p.reply <- outcome{code: 503}
		default:
			if leaseOperation(p.command.Op) || p.command.Op == "res" {
				// The leader's clock goes into the entry. Every peer
				// applies this time, never its own.
				p.command.At = time.Now().UnixMilli()
			}
			index, term, ok := r.node.Propose(p.command)
			if ok {
				pending[index] = waiting{proposal: p, term: term}
			} else {
				p.reply <- outcome{code: 409, leader: r.node.Leader()}
			}
		}
	}
	receive := func(message raft.Message) {
		if r.readyForInstall(message, routes) {
			r.node.Step(message)
		}
	}
~~~

<!-- edit: internal/metad/runtime.go -->
~~~go
		case message := <-r.messages:
			if r.readyForInstall(message, routes) {
				r.node.Step(message)
			}
		case answer := <-r.status:
			answer <- status
		case p := <-r.propose:
			switch {
			case p.ctx.Err() != nil:
			case len(pending) >= 128:
				p.reply <- outcome{code: 503}
			default:
				if leaseOperation(p.command.Op) || p.command.Op == "res" {
					// The leader's clock goes into the entry. Every peer
					// applies this time, never its own.
					p.command.At = time.Now().UnixMilli()
				}
				index, term, ok := r.node.Propose(p.command)
				if ok {
					pending[index] = waiting{proposal: p, term: term}
				} else {
					p.reply <- outcome{code: 409, leader: r.node.Leader()}
				}
			}
~~~

Replace it with:

~~~go
		case message := <-r.messages:
			receive(message)
		case answer := <-r.status:
			answer <- status
		case p := <-r.propose:
			accept(p)
		}
		// Group commit: take every proposal and message already waiting
		// too, so the one save below covers all of them.
	drain:
		for range 256 {
			select {
			case p := <-r.propose:
				accept(p)
			case message := <-r.messages:
				receive(message)
			default:
				break drain
			}
~~~

</details>

Rebuild `metad-fast` and run `bench` again:

~~~text
--- peer 1 ---
recovered peer=1 bytes=0
listening peer=1

--- peer 2 ---
recovered peer=2 bytes=0
listening peer=2
elected peer=2 term=2
persist before sending: invalid persisted suffix at index 288

--- peer 3 ---
recovered peer=3 bytes=0
listening peer=3
elected peer=3 term=1
persist before sending: invalid persisted suffix at index 287

subprocess.TimeoutExpired: Command '['.../bin/disrupt', '-peers', ..., 'seed']' timed out after 180 seconds
~~~

Two of the three peers died as soon as the writes started, and the seeding never finished. The message comes from Storage 02's disk check: a save's entries must start at or before the end of what's already on disk. Something produced a save whose entries start past it.

The cause is in Raft, not the runtime. `replaceSuffix` writes the entries it adds into `ready.Save`, the batch the runtime saves on its next `Take`:

~~~go
save.From = index
save.Entries = slices.Clone(entries)
~~~

That *replaces* whatever the batch held. With one change per `Take`, which is all the runtime ever did before, there was nothing to lose. Now two proposals land before one `Take`: say the first sets `From` to 287 with one entry and the second sets `From` to 288 with one entry: and entry 287 is never saved. The disk holds up to 286 and is asked to write from 288. It refuses, and the peer stops rather than leave a gap in its log.

### Step 6: Let several changes share one save

`replaceSuffix` must *extend or cut* the unsaved suffix when the new entries start inside it or right after it, and only start a new one otherwise. A follower can be told to overwrite part of what it just appended, by a new leader; that's the "cut" case.

A snapshot installed in the same batch has the same problem from the other side: the unsaved suffix may now start before the snapshot. `install` must keep only the unsaved entries after the snapshot's index, and drop them all if the log didn't survive the install.

<details>
<summary>Implementation</summary>

In `internal/raft/stable.go`:

<!-- edit: internal/raft/stable.go -->
~~~go
	n.log = append(n.log[:index-n.snapshot.Index], entries...)
	n.ready.Save.From = index
	n.ready.Save.Entries = slices.Clone(entries)
}
~~~

Replace it with:

~~~go
	n.log = append(n.log[:index-n.snapshot.Index], entries...)
	// Several changes can wait for one save. Extend or cut the suffix not
	// saved yet; replacing it would lose the entries before index.
	save := &n.ready.Save
	if save.From != 0 && index >= save.From && index <= save.From+len(save.Entries) {
		keep := index - save.From
		save.Entries = append(save.Entries[:keep:keep], entries...)
		return
	}
	save.From = index
	save.Entries = slices.Clone(entries)
}
~~~

In `internal/raft/snapshot.go`:

<!-- edit: internal/raft/snapshot.go -->
~~~go
	n.commit = max(n.commit, snapshot.Index)
	n.ready.Save.Snapshot = &snapshot
}
~~~

Replace it with:

~~~go
	n.commit = max(n.commit, snapshot.Index)
	save := &n.ready.Save
	save.Snapshot = &snapshot
	// An unsaved suffix keeps only what the snapshot doesn't cover, and only
	// if the log survived the install.
	if save.From != 0 {
		skip := snapshot.Index + 1 - save.From
		switch {
		case suffix == nil || skip >= len(save.Entries):
			save.From, save.Entries = 0, nil
		case skip > 0:
			save.From, save.Entries = snapshot.Index+1, slices.Clone(save.Entries[skip:])
		}
	}
}
~~~

Create `internal/raft/batch_test.go`:

<!-- file: internal/raft/batch_test.go -->
~~~go
package raft

import (
	"slices"
	"testing"
)

func put(term uint64, value string) Entry {
	return Entry{Term: term, Command: Command{Op: "put", Key: "k", Value: value}}
}

// Group commit steps several messages before one Take. The save must carry
// every entry they added, or the disk refuses it.
func TestSeveralChangesShareOneSave(t *testing.T) {
	cases := []struct {
		name     string
		messages []Message
		want     []Entry
	}{
		{"two appends", []Message{
			{Kind: Append, From: 1, To: 2, Term: 1, Entries: []Entry{put(1, "a")}},
			{Kind: Append, From: 1, To: 2, Term: 1, Prev: 1, PrevTerm: 1, Entries: []Entry{put(1, "b")}},
		}, []Entry{put(1, "a"), put(1, "b")}},
		{"a new leader overwrites the second", []Message{
			{Kind: Append, From: 1, To: 2, Term: 1, Entries: []Entry{put(1, "a"), put(1, "b")}},
			{Kind: Append, From: 3, To: 2, Term: 2, Prev: 1, PrevTerm: 1, Entries: []Entry{put(2, "c")}},
		}, []Entry{put(1, "a"), put(2, "c")}},
	}
	for _, c := range cases {
		var disk Stable
		n := Restore(2, 3, 1, disk)
		for _, m := range c.messages {
			n.Step(m)
		}
		if err := disk.Apply(n.Take().Save, 3); err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if got := Restore(2, 3, 2, disk).Entries(); !slices.Equal(got, c.want) {
			t.Fatalf("%s: disk replays %v, want %v", c.name, got, c.want)
		}
	}
}

// A snapshot that arrives in the same batch keeps only the unsaved entries
// after it.
func TestSnapshotTrimsTheUnsavedSuffix(t *testing.T) {
	var disk Stable
	n := Restore(2, 3, 1, disk)
	n.Step(Message{Kind: Append, From: 1, To: 2, Term: 1, Entries: []Entry{put(1, "a"), put(1, "b"), put(1, "c")}})
	n.Step(Message{Kind: Install, From: 1, To: 2, Term: 1, Snapshot: &Snapshot{Index: 2, Term: 1, Data: "{}"}})
	save := n.Take().Save
	if save.Snapshot == nil || save.From != 3 || len(save.Entries) != 1 {
		t.Fatalf("save %+v, want the snapshot at 2 and entry 3", save)
	}
	if err := disk.Apply(save, 3); err != nil {
		t.Fatal(err)
	}
}
~~~

</details>

~~~bash
go test -race -count=1 -run 'TestSeveralChangesShareOneSave|TestSnapshotTrimsTheUnsavedSuffix' -v ./internal/raft
~~~

<!-- run: go test -race -count=1 ./internal/raft -->

~~~text
=== RUN   TestSeveralChangesShareOneSave
--- PASS: TestSeveralChangesShareOneSave (…)
=== RUN   TestSnapshotTrimsTheUnsavedSuffix
--- PASS: TestSnapshotTrimsTheUnsavedSuffix (…)
PASS
ok  	switchyard/metad/internal/raft
~~~

Each test steps several messages before one `Take`, applies the save to an in-memory disk with the same checks as the real one, and replays the disk. If the save had lost an entry, the disk would refuse it, as the live peers did.

Run `bench` again. With group commit on this machine, 32 clients did 230 cycles a second at 5.9 entries per save, and the follower fetched 4 checkpoints for 1 install. Fewer than before, because fewer messages arrived while it was behind, but still more than it installed.

### Step 7: Check a checkpoint once

Why does one install cost several fetches? The leader sends `Install` to a follower that's behind on every heartbeat and every proposal, until the follower answers. Each copy reaches `readyForInstall`, which fetches and verifies the files again before Raft ever sees the message, and Raft then ignores all but one.

Skip the fetch when the snapshot is no newer than what this peer has applied, because Raft will ignore it, or when it's the one already fetched and checked. Pass the applied index in from the loop and remember the last fetched index.

<details>
<summary>Implementation</summary>

In `internal/metad/checkpoint.go`:

<!-- edit: internal/metad/checkpoint.go -->
~~~go
// leader sends the snapshot again later.
func (r *Runtime) readyForInstall(message raft.Message, routes []string) bool {
	if r.res == nil || message.Kind != raft.Install || message.Snapshot == nil {
~~~

Replace it with:

~~~go
// leader sends the snapshot again later.
//
// The leader resends the snapshot on every heartbeat and every proposal
// until the follower answers, so the same one arrives many times. Only the
// first is worth fetching; checking the files again costs a full hash.
func (r *Runtime) readyForInstall(message raft.Message, routes []string, applied int) bool {
	if r.res == nil || message.Kind != raft.Install || message.Snapshot == nil {
~~~

<!-- edit: internal/metad/checkpoint.go -->
~~~go
	}
	start := time.Now()
~~~

Replace it with:

~~~go
	}
	if man.Index <= applied || man.Index == r.fetched {
		return true // Raft ignores it, or the files are already checked
	}
	start := time.Now()
~~~

<!-- edit: internal/metad/checkpoint.go -->
~~~go
	}
	log.Printf("fetched peer=%d index=%d from=%d bytes=%d in=%s", r.id, man.Index, message.From,
~~~

Replace it with:

~~~go
	}
	r.fetched = man.Index
	log.Printf("fetched peer=%d index=%d from=%d bytes=%d in=%s", r.id, man.Index, message.From,
~~~

In `internal/metad/runtime.go`:

<!-- edit: internal/metad/runtime.go -->
~~~go
	opsToken string          // what POST /ops must present
	every    int             // entries between snapshots
~~~

Replace it with:

~~~go
	opsToken string          // what POST /ops must present
	fetched  int             // the last checkpoint fetched and verified
	every    int             // entries between snapshots
~~~

<!-- edit: internal/metad/runtime.go -->
~~~go
	receive := func(message raft.Message) {
		if r.readyForInstall(message, routes) {
			r.node.Step(message)
~~~

Replace it with:

~~~go
	receive := func(message raft.Message) {
		if r.readyForInstall(message, routes, status.Applied) {
			r.node.Step(message)
~~~

</details>

### Step 8: Give group commit something to batch

The disruption service sends rebookings one at a time, waiting for each reply, so group commit has nothing to batch there. Send them `Workers` at a time, 8 by default. Each rebooking is checked on its own when it's applied, so the order they commit in doesn't matter. The crash counter becomes atomic, and the lab's crash run passes `-workers 1`: with eight in flight, "exit after 10" would leave a different number applied each run.

Concurrency exposed a second bug, in `disrupt check`. It read from `g.Leader()`, which in a fresh process is only a guess: peer 1. Group commit lets a follower fall a few entries further behind the leader than before. When these lessons were built, `check` read a follower at applied 3904 while the leader was at 3908, and reported 4 stranded orders with room that the leader had already moved. A read that must see every committed write has to go to the peer that *says* it leads: `FindLeader` asks each peer's `/status`.

<details>
<summary>Implementation</summary>

In `internal/disrupt/service.go`:

<!-- edit: internal/disrupt/service.go -->
~~~go
	"os"
~~~

Replace it with:

~~~go
	"os"
	"sync"
	"sync/atomic"
~~~

<!-- edit: internal/disrupt/service.go -->
~~~go
	Group      *resclient.Group
	CrashAfter int // the lab's fault switch: exit after this many rebookings
	sent       int
}
~~~

Replace it with:

~~~go
	Group      *resclient.Group
	Workers    int // rebookings in flight at once; group commit saves them together
	CrashAfter int // the lab's fault switch: exit after this many rebookings
	sent       atomic.Int64
}
~~~

<!-- edit: internal/disrupt/service.go -->
~~~go
		}
		refused, refusedPax := 0, 0
		for _, q := range plan.Requests {
			reply, err := s.Group.SendOps(q)
			if err != nil {
				return rep, err
			}
			if reply.Error != "" {
~~~

Replace it with:

~~~go
		}
		replies, err := s.send(plan.Requests)
		if err != nil {
			return rep, err
		}
		refused, refusedPax := 0, 0
		for i, reply := range replies {
			q := plan.Requests[i]
			if reply.Error != "" {
~~~

<!-- edit: internal/disrupt/service.go -->
~~~go
			rep.MovedPax += pax[q.Order]
			if s.sent++; s.sent == s.CrashAfter {
				os.Exit(71)
			}
		}
~~~

Replace it with:

~~~go
			rep.MovedPax += pax[q.Order]
		}
~~~

<!-- edit: internal/disrupt/service.go -->
~~~go
	return rep, nil
}
~~~

Replace it with:

~~~go
	return rep, nil
}

// send proposes every request, Workers at a time. Each is checked on its
// own when it's applied, so the order they commit in doesn't matter.
func (s *Service) send(requests []resv.Request) ([]resv.Reply, error) {
	replies := make([]resv.Reply, len(requests))
	errs := make([]error, len(requests))
	slots := make(chan struct{}, max(s.Workers, 1))
	var wg sync.WaitGroup
	for i, q := range requests {
		slots <- struct{}{}
		wg.Add(1)
		go func() {
			defer func() { <-slots; wg.Done() }()
			replies[i], errs[i] = s.Group.SendOps(q)
			if errs[i] == nil && replies[i].Error == "" && s.sent.Add(1) == int64(s.CrashAfter) {
				os.Exit(71)
			}
		}()
	}
	wg.Wait()
	for _, err := range errs {
		if err != nil {
			return nil, err
		}
	}
	return replies, nil
}
~~~

In `internal/resclient/client.go`:

<!-- edit: internal/resclient/client.go -->
~~~go

// Leader is the peer that last accepted a write.
func (g *Group) Leader() int { return int(max(g.leader.Load(), 1)) }
~~~

Replace it with:

~~~go

// Leader is the peer that last accepted a write. Before the first write
// it's only a guess: peer 1.
func (g *Group) Leader() int { return int(max(g.leader.Load(), 1)) }

// FindLeader asks every peer and returns the one that says it leads. A
// read that must see every committed write goes there, not to a guess.
func (g *Group) FindLeader() (int, error) {
	for range 40 {
		for peer := 1; peer <= len(g.clients); peer++ {
			var s struct{ Role string }
			if g.Get(peer, "/status", &s) == nil && s.Role == "leader" {
				g.leader.Store(int64(peer))
				return peer, nil
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	return 0, ErrNoLeader
}
~~~

In `cmd/disrupt/main.go`:

<!-- edit: cmd/disrupt/main.go -->
~~~go
	crashAfter := flag.Int("crash-after", 0, "run: exit with status 71 after this many rebookings")
	count := flag.Int("orders", 600, "seed: two-leg orders to sell")
~~~

Replace it with:

~~~go
	crashAfter := flag.Int("crash-after", 0, "run: exit with status 71 after this many rebookings")
	workers := flag.Int("workers", 8, "run: rebookings in flight at once")
	count := flag.Int("orders", 600, "seed: two-leg orders to sell")
~~~

<!-- edit: cmd/disrupt/main.go -->
~~~go
		defer client.Close()
		svc := &disrupt.Service{TT: tt, Group: g, CrashAfter: *crashAfter}
		for range *limit {
~~~

Replace it with:

~~~go
		defer client.Close()
		svc := &disrupt.Service{TT: tt, Group: g, Workers: *workers, CrashAfter: *crashAfter}
		for range *limit {
~~~

<!-- edit: cmd/disrupt/main.go -->
~~~go
func check(g *resclient.Group, tt *disrupt.Timetable) error {
	view, spare, err := disrupt.State(g, g.Leader())
	if err != nil {
~~~

Replace it with:

~~~go
func check(g *resclient.Group, tt *disrupt.Timetable) error {
	leader, err := g.FindLeader()
	if err != nil {
		return err
	}
	view, spare, err := disrupt.State(g, leader)
	if err != nil {
~~~

In `lab/reservations.py`:

<!-- edit: lab/reservations.py -->
~~~python

    crashed = service(cluster, kafka, "run", flags=("-crash-after", "10"))
    assert crashed.returncode == 71, (crashed.returncode, crashed.stdout, crashed.stderr)
~~~

Replace it with:

~~~python

    crashed = service(cluster, kafka, "run", flags=("-workers", "1", "-crash-after", "10"))
    assert crashed.returncode == 71, (crashed.returncode, crashed.stdout, crashed.stderr)
~~~

<!-- edit: lab/reservations.py -->
~~~python

    second = service(cluster, kafka, "run", wait="20s")
    after = service(cluster, kafka, "check")
    assert after.returncode == 0, f"after the restart: {after.stdout.strip()}; {after.stderr.strip()}"
    print("restarted:", ok(second))
    print("after the restart:", after.stdout.strip())
~~~

Replace it with:

~~~python

    second = service(cluster, kafka, "run", wait="30s")
    print("restarted:", second.stdout.strip() or second.stderr.strip())
    after = service(cluster, kafka, "check")
    assert after.returncode == 0, f"after the restart: {after.stdout.strip()}; {after.stderr.strip()}"
    ok(second)
    print("after the restart:", after.stdout.strip())
~~~

</details>

Run lesson 05's lab again, to check the service still finishes a crashed event:

~~~bash
go build -race -o bin/metad ./cmd/metad
go build -o bin/disrupt ./cmd/disrupt
python3 -B lab/reservations.py disrupt bin/metad "$METAD_WAL_WRITER" "$INV_BIN" day.csv
~~~

<!-- run: go build -race -o bin/metad ./cmd/metad && go build -o bin/resctl ./cmd/resctl && go build -o bin/disrupt ./cmd/disrupt && DISRUPT=$PWD/bin/disrupt RESCTL=$PWD/bin/resctl python3 -B lab/reservations.py disrupt bin/metad $PWD/klog/target/debug/metad-wal $PWD/inventory/target/debug/inv day.csv -->

### Step 9: Measure again

Rebuild `metad-fast` and `disrupt`, and run `bench` once more:

<!-- run: cargo build --quiet --release --manifest-path klog/Cargo.toml --bin metad-wal && cargo build --quiet --release --manifest-path inventory/Cargo.toml --bin inv && go build -o bin/metad-fast ./cmd/metad && go build -o bin/resbench ./cmd/resbench && go build -o bin/resctl ./cmd/resctl && go build -o bin/disrupt ./cmd/disrupt && RESBENCH=$PWD/bin/resbench DISRUPT=$PWD/bin/disrupt RESCTL=$PWD/bin/resctl python3 -B lab/reservations.py bench $PWD/bin/metad-fast $PWD/klog/target/release/metad-wal $PWD/inventory/target/release/inv day.csv -->

~~~text
loaded 274 legs
booked o1 through leader 1; the retried hold answered ticketed
ticketed 1186 two-leg orders (2936 pax); 14 refused by a class limit
search on the leader: 8000 searches, 8 clients: 7024/s, p50 740µs, p99 3.46ms, max 8ms
search on the follower: 8000 searches, 8 clients: 6569/s, p50 840µs, p99 3.53ms, max 6ms
hold on F0003: 200 offer+hold+cancel cycles, 1 clients: 42/s, p50 22.91ms, p99 37.66ms, max 88ms; 1.0 entries per save
hold on F0003: 800 offer+hold+cancel cycles, 8 clients: 72/s, p50 106.89ms, p99 241.57ms, max 265ms; 1.8 entries per save
hold on F0003: 1600 offer+hold+cancel cycles, 32 clients: 218/s, p50 134.55ms, p99 292.66ms, max 311ms; 6.6 entries per save
stopped follower 2; 400 offer+hold+cancel cycles, 8 clients: 87/s, p50 89.5ms, p99 198.48ms, max 206ms
follower 2 restarted and caught up in 0.41 s; over its life it fetched 2 checkpoints and installed 2
leader's last checkpoint: index=12820 bytes=493916+1385653 in=101.971ms
published ops-dxb-1 key=DXB partition=0 offset=0
rebook: ops-dxb-1: 15 flights late, 61 orders (149 pax) stranded; moved 41 orders (95 pax) in 1 rounds, 0 refused and replanned, 20 orders (54 pax) left without a seat; handled in 137ms, 2.137s after it was published
all 274 legs: ticketed + available = booking limit; 4201 orders
~~~

Side by side, all three runs from the same session:

| Measure | Before | Group commit | Both fixes, 8 workers |
|---|---|---|---|
| Hold cycles/s, 1 client | 41 | 42 | 42 |
| Hold cycles/s, 8 clients | 51 | 87 | 72 |
| Hold cycles/s, 32 clients | 67 | 230 | 218 |
| Entries per save, 32 clients | 1.0 | 5.9 | 6.6 |
| Hold cycles/s, follower stopped | 27 | 106 | 87 |
| Checkpoints fetched / installed | 181 / 4 | 4 / 1 | 2 / 2 |
| Closure handled | 782 ms | 344 ms | 137 ms |
| Search on the follower, p99 | 3.75 ms | 3.38 ms | 3.53 ms |

What changed, and what didn't:

- **One client is unchanged**, as the model said: with one write in flight there's nothing to batch. Only a faster disk moves that number.
- **32 clients went from 67 to over 200 cycles a second**, more than three times, because each fsync now carries six entries.
- **8 clients and the follower-stopped run moved around between runs**, 72 to 87 and 87 to 106. Differences that size are noise on this machine; run it three times before believing one. The difference between 67 and 218 is not noise.
- **Fetches now equal installs.**
- **The closure** went from 782 ms to 344 ms with group commit alone, then to 137 ms once the service sent rebookings eight at a time.
- **Search didn't move**, because searches never touched the log.

The leader's checkpoint, 1.9 MB written in about 100 ms, runs inside the event loop, so every write waits for it once every 512 entries. That's the next thing to fix, and it's one of the exercises.

### Step 10: Choose the targets

Now you can set targets, and lesson 07's gate will check them. Prefer targets that hold on any machine: ratios and counts, not times.

| Target | Threshold | Measured here | Why this threshold |
|---|---|---|---|
| Entries per save, 32 clients | ≥ 2 | 6.6 | Without group commit it's exactly 1.0 on any disk |
| Checkpoints fetched = installed | equal | 2 = 2 | A count, not a time |
| Follower catch-up after a restart | ≤ 5 s | 0.41 s | Generous: a slow CI runner must pass |
| Search on a follower | ≥ 1,000/s, p99 ≤ 25 ms | 6,569/s, 3.5 ms | About 7× below measured |
| Closure handled | ≤ 3 s | 137 ms | Kafka's own timeouts are seconds |

Absolute times only catch something going badly wrong. The ratio catches the exact regression this lesson fixed.

## Break it

Put the old `replaceSuffix` back, the two lines that replace the unsaved suffix, and run the Raft tests:

~~~text
--- FAIL: TestSeveralChangesShareOneSave (…)
    batch_test.go:36: two appends: invalid persisted suffix at index 2
FAIL
FAIL	switchyard/metad/internal/raft
FAIL
~~~

The test fails with the same message the live peers died with, at index 2 instead of 288. A crash that took a running cluster and a load generator to show now takes a unit test that runs in milliseconds, and it will fail the moment anyone reintroduces it. Put the fix back.

## Check it

- [ ] `bench` runs and prints entries per save for each hold run
- [ ] You can explain the one-client number from your fsync measurement
- [ ] With group commit, 32 clients show more than 2 entries per save and at least twice the cycles per second of your first run
- [ ] `TestSeveralChangesShareOneSave` and `TestSnapshotTrimsTheUnsavedSuffix` pass, and the first fails with the old `replaceSuffix`
- [ ] The restarted follower fetched exactly as many checkpoints as it installed
- [ ] `disrupt` still passes, with the crash run at `-workers 1`

## If it goes wrong

| Symptom | Likely cause | Fix |
|---|---|---|
| `fork/exec klog/target/release/metad-wal: no such file or directory` | A relative path: each peer runs in its own directory | Pass `$PWD/...` paths |
| `persist before sending: invalid persisted suffix` | Group commit with the old `replaceSuffix`, or `install` not trimming the unsaved suffix | Step 6 |
| Entries per save stays near 1.0 at 32 clients | The drain is missing, or something inside it saves | Take and save once per turn, after the drain |
| Hold numbers vary by 2× between runs | Something else is using the disk or CPU | Close it; compare only runs from the same session |
| `bench` fails at `agree` after the follower restart | The follower is still re-checking checkpoints and falls further behind | Step 7 |
| `disrupt check` reports stranded orders with room right after a clean run | It read a follower that hadn't caught up | `check` must use `FindLeader` |
