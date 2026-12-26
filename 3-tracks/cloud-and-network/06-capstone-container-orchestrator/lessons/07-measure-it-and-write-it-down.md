# 07 Measure it and write it down

> Container orchestrator capstone · Week 3 · Time: ~5 h · Builds on: 06

## The problem

It works, on three small nodes with a dozen containers. What does the door cost each request? How long does a rollout of fifty replicas take? Does asking for more processor time really get you any?

And the question that a laptop seems unable to answer: would it still work with a hundred nodes?

## The mental model

You don't need a hundred machines to find out what a hundred machines would do to the *control plane*. It only sees reports. Made-up nodes send the same reports as real ones, and cost nothing.

~~~text
  what you measure       with                       tells you about
  door, rollouts, faults real containers, 3 nodes   times a user would notice
  requests and weights   real containers, 1 node    whether a request means anything
  Step                   300 made-up nodes          when the control plane becomes the problem
~~~

## The pattern

**Ask how it grows, not how fast it is.** One number says little: 7 ms is quick. Two or three sizes say much more. If ten times the work takes ten times as long, you can plan for it. If it takes 165 times as long, you've found your limit, and you'll meet it suddenly.

## Build it

### Step 1: Predict

Write down what you expect, before you measure:

1. How much time does the door add to a request?
2. A rollout of 3 replicas takes about 1.6 seconds. And one of 12?
3. A node dies. How long until its replicas are ready elsewhere, and which part of that is waiting?
4. Two services compete for one processor. One asked for 300 thousandths, the other for 600, and the other one takes all it can get. What happens to the first? And if it had only asked for 50, but needs 200?
5. How long does `Step` take to find places for 100 replicas on 10 nodes, for 1,000 on 100, and for 3,000 on 300?

### Step 2: The whole system

<!-- file: lab/bench.py -->
~~~python
"""Measures the orchestrator: lab/scope.sh python3 lab/bench.py"""

import subprocess
import tempfile
import time
from pathlib import Path

from cluster import Cluster, remove, wait


def times(load: subprocess.Popen) -> str:
    """What load printed: the times, and the failures if there were any."""
    lines = load.communicate()[0].splitlines()
    failed = [line.strip() for line in lines if "FAILED" in line]
    return ", ".join([lines[0].split(": ", 1)[1], *failed])


def door(lab: Cluster) -> None:
    lab.apply("v1", 4)
    replica = lab.ready(4)[0]["report"]["address"]
    for name, url in ("direct", f"http://{replica}"), ("through the door", None):
        print(f"{name:18} {times(lab.load(rate=500, seconds=5, url=url))}")


def rollouts(lab: Cluster) -> None:
    for replicas in 3, 6, 12:
        lab.apply("v1", replicas)
        lab.ready(replicas)
        start = time.monotonic()
        lab.apply("v2", replicas)
        lab.ready(replicas)
        print(f"roll out {replicas:2} replicas  {time.monotonic() - start:.1f} s")


def dead_nodes(lab: Cluster) -> None:
    lab.apply("v2", 6)
    lab.ready(6)
    took = []
    for i in range(6):
        node = lab.nodes[i % 3]
        lab.kill(node)
        start = time.monotonic()
        moved = lambda gone=node: all(r["node"] != gone for r in lab.ready(6))  # noqa: E731
        wait("new places", moved)
        took.append(time.monotonic() - start)
        lab.start(node)
        time.sleep(0.5)
    print("replace a dead node ", " ".join(f"{t:.1f}" for t in sorted(took)), "s")


def neighbour(root: Path) -> None:
    """Two services on one node with one processor. One of them wants all of it."""
    for mine, theirs in (300, None), (300, 600), (50, 600):
        lab = Cluster(root, nodes=1)
        lab.apply("v1", 1, cpu=mine)
        lab.ready(1)
        noise = None
        if theirs:
            lab.apply("v2", 1, cpu=theirs, name="noisy")
            wait("the neighbour", lambda: lab.answers("noisy"))
            noise = lab.load("/burn?n=100", rate=20, seconds=7, service="noisy")
        load = lab.load("/burn?n=4", rate=50, seconds=5)
        result = times(load)
        restarts = sum(r["report"]["restarts"] for r in lab.replicas())
        print(f"asked for {mine:3}, neighbour {theirs or '-':>3}  {result}, restarts {restarts}")
        if noise:
            noise.communicate()
        lab.stop()
        remove(root)


if __name__ == "__main__":
    top = Path(tempfile.mkdtemp(prefix="bench-"))
    cluster = Cluster(top / "lab")
    try:
        door(cluster)
        rollouts(cluster)
        dead_nodes(cluster)
    finally:
        cluster.stop()
    remove(top / "lab")
    neighbour(top / "lab")
    top.rmdir()
~~~

~~~bash
lab/scope.sh python3 lab/bench.py
~~~

<!-- run: python3 -m py_compile lab/bench.py && rm -rf lab/__pycache__ -->

It takes about a minute. On the reference machine:

~~~text
direct             p50 0.9 ms, p99 1.6 ms, slowest 1.8 ms
through the door   p50 1.2 ms, p99 2.0 ms, slowest 2.4 ms
roll out  3 replicas  1.6 s
roll out  6 replicas  2.8 s
roll out 12 replicas  5.0 s
replace a dead node  2.2 2.2 2.2 2.3 2.4 2.4 s
asked for 300, neighbour   -  p50 5.8 ms, p99 6.5 ms, slowest 7.2 ms, restarts 0
asked for 300, neighbour 600  p50 6.1 ms, p99 10.9 ms, slowest 14.7 ms, restarts 0
asked for  50, neighbour 600  p50 33.4 ms, p99 69.3 ms, slowest 169.3 ms, restarts 0
~~~

- **The door costs about 0.3 ms** in the middle. That's one more connection on the same machine. Its list, its lock and its choice hardly count.
- **Rollouts take about 0.4 s per replica,** because only one is replaced at a time. For 50 replicas that's 20 seconds, and for 500 more than three minutes. If that's too slow, let `Surge` grow with the number of replicas. What does that cost?
- **Replacing a dead node** takes the lease and a bit. The rest of the system could be infinitely fast, and you'd hardly notice.
- **An honest request is worth something.** With 300 asked for, the noisy neighbour cost a little. The same service that had asked for only 50 got an answer in 33 ms instead of 6, and one time in a hundred in 69.

That last row is the one to remember. Nothing was limited, nothing failed, and no graph of the noisy service shows anything wrong. The quiet one said that it needed less than it does, and on every other day that didn't matter.

The reference got this experiment wrong at first. Both rows looked the same, about 57 ms at p99. The "node with one processor" was a quota on a machine with 16 of them: the neighbour used up everybody's time on several processors at once, and then the whole node had to wait. Since then, `lab/cluster.py` puts each node on a processor of its own. **If a measurement contradicts what you believe, one of the two is wrong. Find out which, before you write either of them down.**

### Step 3: A hundred nodes on paper

<!-- file: control/cluster/scale_test.go -->
~~~go
package cluster

import (
	"fmt"
	"log"
	"os"
	"path/filepath"
	"testing"
	"time"

	"switchyard/control/place"
)

// BenchmarkStep times the steps of a control plane with a lot to look after: first the one that
// finds a place for everything, and then those in which there's nothing to do.
func BenchmarkStep(b *testing.B) {
	log.SetOutput(b.Output())
	defer log.SetOutput(os.Stderr)
	for _, nodes := range []int{10, 100, 300} {
		services := nodes // with ten replicas each
		fill := func(b *testing.B) *Cluster {
			clock := time.Unix(0, 0)
			c, err := Open(filepath.Join(b.TempDir(), "state.json"), place.Pack, func() time.Time { return clock })
			if err != nil {
				b.Fatal(err)
			}
			for i := range nodes {
				c.Sync(fmt.Sprintf("node-%d", i), place.Size{CPU: 4000, Memory: 8000}, nil)
			}
			for i := range services {
				s := web
				s.Name, s.Replicas = fmt.Sprintf("web-%d", i), 10
				if err := c.Apply(s); err != nil {
					b.Fatal(err)
				}
			}
			return c
		}
		b.Run(fmt.Sprintf("place/%d", nodes*10), func(b *testing.B) {
			for b.Loop() {
				b.StopTimer()
				c := fill(b)
				b.StartTimer()
				if err := c.Step(); err != nil {
					b.Fatal(err)
				}
			}
		})
		b.Run(fmt.Sprintf("rest/%d", nodes*10), func(b *testing.B) {
			c := fill(b)
			c.Step()
			for b.Loop() {
				c.Step()
			}
		})
	}
}
~~~

~~~bash
go -C control test ./cluster -run xxx -bench Step -benchtime 1x
~~~

It takes a minute, and that's already the answer:

~~~text
BenchmarkStep/place/100-16         	       1	   7322143 ns/op
BenchmarkStep/rest/100-16          	       1	    145656 ns/op
BenchmarkStep/place/1000-16        	       1	1205364162 ns/op
BenchmarkStep/rest/1000-16         	       1	   2556390 ns/op
BenchmarkStep/place/3000-16        	       1	30046758355 ns/op
BenchmarkStep/rest/3000-16         	       1	  18132568 ns/op
~~~

Ten times the size took 165 times as long, and three times as much again took 25 times as long. That's more than square: it grows nearly with the *cube*.

What does that mean for a cluster? `Step` holds the lock, and every agent's sync waits for it. The reference let 300 made-up nodes talk to a real `orchd`, and asked for three services of 1,000 replicas each. For 35 seconds nothing happened, and 4,800 syncs failed. In that time, no dead node would have been noticed, no crashed replica replaced, and the door would have kept an old list.

Then it recovered, and it was lucky. All leases had long run out. But the syncs that had been waiting for the lock got it just before the next `Step` did, and so every node looked alive again. The other way round, `orchd` would have written off the whole cluster, only because it had been busy. **A control plane that's too slow draws the same wrong conclusion as one that has just started: "I haven't heard from anybody".**

### Step 4: Find it and fix it

You can find the reason with a profile, or by reading `placeAll` with the question "how often?":

- once for each replica that needs a place,
- it calls `room` for each node,
- and `room` looks at *every replica in the cluster* to find those on that node.

Replicas times nodes times replicas. For 3,000 that's 2.7 billion looks, to answer nearly the same question again and again. Between two placements only one node changes. So count once, and then keep the count up to date:

<!-- edit: control/cluster/cluster.go -->
~~~go
func (c *Cluster) placeAll(next *State) {
	var names []string
	for name := range c.nodes {
		if c.alive(name) {
			names = append(names, name)
		}
	}
	slices.Sort(names)
	for _, r := range slices.SortedFunc(maps.Values(next.Replicas), byID) {
		if r.Node != "" {
			continue
		}
		nodes := make([]place.Node, len(names))
		for i, name := range names {
			nodes[i] = c.room(next, name, r.Service)
		}
~~~

Replace it with:

~~~go
func (c *Cluster) placeAll(next *State) {
	var homeless []Replica
	for _, r := range next.Replicas {
		if r.Node == "" {
			homeless = append(homeless, r)
		}
	}
	if len(homeless) == 0 {
		return
	}
	slices.SortFunc(homeless, byID)
	rooms := c.rooms(next)
	names := slices.Sorted(maps.Keys(rooms))
	names = slices.DeleteFunc(names, func(name string) bool { return !c.alive(name) })
	nodes := make([]place.Node, len(names))
	for _, r := range homeless {
		for i, name := range names {
			room := rooms[name]
			nodes[i] = place.Node{Total: c.nodes[name].size, Used: room.used, Same: room.of[r.Service]}
		}
~~~

<!-- edit: control/cluster/cluster.go -->
~~~go
			next.Replicas[r.ID] = r
			log.Printf("%s goes to node %s", r.ID, r.Node)
~~~

Replace it with:

~~~go
			next.Replicas[r.ID] = r
			rooms[r.Node].add(r.Service, r.Size)
			log.Printf("%s goes to node %s", r.ID, r.Node)
~~~

<!-- edit: control/cluster/cluster.go -->
~~~go

// room adds up what a node has: all that we gave it, and all that it still reports. A container
// that we've told it to stop takes up its room until it's gone.
func (c *Cluster) room(next *State, name, service string) place.Node {
	n := place.Node{Total: c.nodes[name].size}
	for _, r := range next.Replicas {
		if r.Node == name {
			n.Used = n.Used.Plus(r.Size)
			n.Same += b2i(r.Service == service)
		}
	}
	for id, report := range c.nodes[name].reports {
		if _, ours := next.Replicas[id]; !ours {
			n.Used = n.Used.Plus(report.Size)
		}
	}
	return n
}
~~~

Replace it with:

~~~go

// room is what's taken on a node.
type room struct {
	used place.Size
	of   map[string]int // replicas of each service
}

func (r *room) add(service string, size place.Size) {
	r.used = r.used.Plus(size)
	r.of[service]++
}

// rooms adds up what every node has, in one go: all that we gave it, and all that it still
// reports. A container that we've told it to stop takes up its room until it's gone.
func (c *Cluster) rooms(next *State) map[string]*room {
	rooms := map[string]*room{}
	for name, n := range c.nodes {
		rooms[name] = &room{of: map[string]int{}}
		for id, report := range n.reports {
			if _, ours := next.Replicas[id]; !ours {
				rooms[name].used = rooms[name].used.Plus(report.Size)
			}
		}
	}
	for _, r := range next.Replicas {
		if rooms[r.Node] != nil {
			rooms[r.Node].add(r.Service, r.Size)
		}
	}
	return rooms
}
~~~

<!-- edit: control/cluster/status.go -->
~~~go
	}
	for _, name := range slices.Sorted(maps.Keys(c.nodes)) {
~~~

Replace it with:

~~~go
	}
	rooms := c.rooms(&c.saved)
	for _, name := range slices.Sorted(maps.Keys(c.nodes)) {
~~~

<!-- edit: control/cluster/status.go -->
~~~go
			Total:  c.nodes[name].size,
			Used:   c.room(&c.saved, name, "").Used,
			Silent: c.now().Sub(c.nodes[name].seen).Round(time.Millisecond).Seconds(),
~~~

Replace it with:

~~~go
			Total:  c.nodes[name].size,
			Used:   rooms[name].used,
			Silent: c.now().Sub(c.nodes[name].seen).Round(time.Millisecond).Seconds(),
~~~

~~~bash
go -C control test -race ./...
go -C control test ./cluster -run xxx -bench Step -benchtime 1x
~~~

<!-- run: test -z "$(gofmt -l control)" && go -C control vet ./... && go -C control test -race ./... && go -C control test ./cluster -run xxx -bench Step -benchtime 1x -->

~~~text
BenchmarkStep/place/100-16         	       1	   5822047 ns/op
BenchmarkStep/rest/100-16          	       1	    153332 ns/op
BenchmarkStep/place/1000-16        	       1	  15413882 ns/op
BenchmarkStep/rest/1000-16         	       1	   2813044 ns/op
BenchmarkStep/place/3000-16        	       1	  61535227 ns/op
BenchmarkStep/rest/3000-16         	       1	  13320641 ns/op
~~~

Half a minute became 62 ms, nearly 500 times less. And it grows differently now: three times the size takes four times as long, and not 25. The 300 made-up nodes had their 3,000 replicas within three seconds, and not one sync failed.

The tests from lessons 03 to 06 passed without a change. That's what they're for: they say what must be true, and not how it's done. Run chaos once more, too.

### Step 5: Choose the targets

The gate runs on machines you've never seen, so it can't check milliseconds against yours. These targets hold anywhere, because being wrong means a different *kind* of result:

| Target | Measured here | Without the feature |
|---|---|---|
| Rollouts lose no `POST` | 0 in 5 runs, and in 25 rollouts back to back | 38 of 350, with requests of one second |
| A restart of `orchd` moves nothing | 4 of 4 still the same | 0 of 4 |
| A dead node's replicas come back | about 2.3 s | Never |
| Every `GET` is answered in chaos | 10 of 10 runs | 1 lost in 3,500 |
| Never more on a node than fits | 10 of 10 runs | 4 containers in a node for 3 |

### Step 6: Write it down

Create `results/README.md` with your own numbers: the machine, the commands, the outputs from lessons 03 to 07, and for each one a sentence on what it doesn't show.

Then open the `DESIGN.md` that you wrote before lesson 01. Don't rewrite it to look clever. Fill in **What changed**: what you had planned, what you did instead, and which measurement or failure changed your mind. These are worth a paragraph each:

- **Who asks whom,** and what that gave you when `orchd` was away.
- **When a node counts as dead,** and what you decided about a node that isn't.
- **How a replica stops,** and what the doors have to do with it.
- **What chaos found.** Did your design have the same gaps?
- **Known limits.** At least: one `orchd` with one disk, one door, one shared token without TLS, containers that die with their agent, replicas that never move once they have a place, and nodes that are really one laptop.
- **What you'd do next** for ten times the nodes, and for a cluster in three buildings. They're different answers.

Read the finished document as if you'd never seen the code. If you can't tell from it what the system promises on a bad day, neither can your reviewer.

## Check it

- `go -C control test -race ./...` passes, and placing 3,000 replicas takes well under a second.
- You predicted five numbers, and can explain the one that you got most wrong.
- `results/README.md` exists, and `DESIGN.md` has a **What changed** section that names at least one thing you got wrong.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| The two rows with a neighbour look the same | Is the node really on one processor? `taskset -cp $(pgrep -x agent)` |
| `restarts` isn't 0 in the last row | The replica got so little time that it missed three health checks. That's a result: write it down |
| Results jump around between runs | Something else is running, or the laptop is hot |
| `place/3000` is still slow | Something in `placeAll` looks at every replica for every node. Look for a loop in a loop |

Next: [Run the gate](08-run-the-gate.md).
