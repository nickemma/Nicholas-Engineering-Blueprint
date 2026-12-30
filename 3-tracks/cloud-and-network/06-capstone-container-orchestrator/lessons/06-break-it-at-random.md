# 06 Break it at random

> Container orchestrator capstone · Week 2 · Time: ~4 h · Builds on: 05

## The problem

So far, you broke one thing at a time, and you knew what to look for. Your tests check the ways to fail that you thought of. The others are still in there.

They hide in combinations. A node dies during a rollout. The control plane restarts while another node is frozen. There are too many of these to write down.

## The mental model

Let dice decide what breaks and when. Then you can't say what *should* happen next, so a test can't compare with an expected answer. What you can say is what must be true **whatever** happens:

| Promise | When | Checked how |
|---|---|---|
| A rollout loses no request | Always, if nothing else breaks | `POST`s during rollouts only |
| Somebody answers every question | Always | `GET`s during everything |
| No node holds more than fits | Always | Counting cgroups, 20 times a second |
| Everything is as it was asked for | A few seconds after the last fault | `status` |
| Nothing is left behind | After the end | cgroups and directories |

## The pattern

**Check from outside.** The third promise is about real containers. If the check asked `orchd` how many there are, it would get an answer from the program that may be wrong. So it looks into `/sys/fs/cgroup`, where nobody's opinion counts.

## Build it

### Step 1: The dice

<!-- file: lab/chaos.py -->
~~~python
"""Breaks things at random under load, and checks what we promised.

    lab/scope.sh python3 lab/chaos.py [--seed N] [--seconds S] [--only rollout,crash,...]
"""

import argparse
import random
import subprocess
import tempfile
import time
from pathlib import Path

from cluster import MEMORY, Cluster, remove, wait

REPLICAS, SIZE = 5, 128  # MB. Three fit on a node, so without one node there's room for just one more
EVENTS = ("rollout", "crash", "stick", "plug", "freeze", "orchd")


class Chaos:
    def __init__(self, lab: Cluster, dice: random.Random) -> None:
        self.lab, self.dice = lab, dice
        self.version = "v1"
        self.back: list[tuple[float, str, str]] = []  # when, what, and how to repair it
        self.count = dict.fromkeys(EVENTS, 0)
        self.start = time.monotonic()

    def say(self, what: str) -> None:
        print(f"{time.monotonic() - self.start:6.1f}  {what}", flush=True)

    def event(self, what: str) -> None:
        """Lets one thing happen, unless it's too much at once: one node, and orchd, may be away."""
        away = {name for _, name, _ in self.back}
        nodes = [n for n in self.lab.nodes if n not in away]
        if what in ("plug", "freeze") and len(nodes) < len(self.lab.nodes):
            return
        if what in ("rollout", "orchd") and "orchd" in away:
            return
        ready = [r for r in self.lab.replicas() if r["report"]["state"] == "ready"]
        if what in ("crash", "stick") and not ready:
            return
        self.count[what] += 1
        until = time.monotonic() + self.dice.uniform(0.5, 5)
        match what:
            case "rollout":
                self.version = "v2" if self.version == "v1" else "v1"
                self.lab.apply(self.version, REPLICAS, memory=SIZE)
                self.say(f"roll out {self.version}")
            case "crash" | "stick":
                victim = self.dice.choice(ready)
                url = f"http://{victim['report']['address']}/{what}"
                subprocess.run(["curl", "-s", "-m", "1", url], capture_output=True)
                self.say(f"{what} {victim['id']}")
            case "plug" | "freeze":
                node = self.dice.choice(nodes)
                self.lab.kill(node) if what == "plug" else self.lab.freeze(node)
                self.back.append((until, node, what))
                self.say(f"{what} node {node}")
            case "orchd":
                self.lab.kill("orchd")
                self.back.append((until, "orchd", what))
                self.say("kill orchd")

    def repair(self, everything: bool = False) -> None:
        for item in list(self.back):
            until, name, what = item
            if everything or time.monotonic() > until:
                self.lab.freeze(name, False) if what == "freeze" else self.lab.start(name)
                self.back.remove(item)
                self.say(f"{name} is back")

    def check_room(self) -> None:
        """Counts the containers that there really are, whatever anybody says about them."""
        for node in self.lab.nodes:
            boxes = running(self.lab.groups / node)
            if boxes * SIZE > MEMORY * 7 // 8:
                raise SystemExit(f"FAILED: node {node} has {boxes} containers of {SIZE} MB")

    def settled(self) -> bool:
        replicas = self.lab.replicas()
        return len(replicas) == REPLICAS and all(
            r["new"] and r["report"]["state"] == "ready" for r in replicas
        )


def running(node: Path) -> int:
    """The groups with something in them. One that rb left when it was killed is empty."""
    events = node.glob("box-*/cgroup.events")
    return sum(_read(file).startswith("populated 1") for file in events)


def _read(file: Path) -> str:
    try:
        return file.read_text()
    except OSError:  # it has just gone
        return ""


def end(lab: Cluster) -> None:
    lab.ctl("delete", "web")
    wait("the end of all containers", lambda: not any(running(lab.groups / n) for n in lab.nodes))
    wait("no replicas", lambda: not lab.replicas())


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--seed", type=int, default=random.randrange(10000))
    parser.add_argument("--seconds", type=float, default=30)
    parser.add_argument("--only", default=",".join(EVENTS))
    parser.add_argument("--method", default="GET")
    args = parser.parse_args()
    print(f"seed {args.seed}")
    dice = random.Random(args.seed)
    root = Path(tempfile.mkdtemp(prefix="chaos-")) / "lab"
    lab = Cluster(root)
    try:
        lab.apply("v1", REPLICAS, memory=SIZE)
        lab.ready(REPLICAS)
        chaos = Chaos(lab, dice)
        load = lab.load(rate=100, seconds=args.seconds + 5, method=args.method)
        while time.monotonic() < chaos.start + args.seconds:
            chaos.event(dice.choice(args.only.split(",")))
            pause = time.monotonic() + dice.uniform(0.2, 2)
            while time.monotonic() < pause:
                chaos.repair()
                chaos.check_room()
                time.sleep(0.05)
        chaos.repair(everything=True)
        quiet = time.monotonic()
        wait("everything as it was asked for", chaos.settled, 40)
        chaos.say(f"quiet: as it was asked for after {time.monotonic() - quiet:.1f} s")
        print(load.communicate()[0], end="")
        print("events:", ", ".join(f"{n} {what}" for what, n in chaos.count.items() if n))
        if load.returncode:
            raise SystemExit("FAILED: requests were lost")

        end(lab)
        # rb clears up after dead containers when it starts the next one. So start one on each node.
        lab.apply("v1", len(lab.nodes))
        lab.ready(len(lab.nodes))
        for node in lab.nodes:
            files = len(list((root / node / "store/containers").iterdir()))
            if files != 1:
                raise SystemExit(f"FAILED: node {node} runs one container, and has files of {files}")
        end(lab)
        wait("the end of all groups", lambda: not list(lab.groups.glob("*/box-*")))
        print("ok: nothing is left")
    finally:
        lab.stop()
    remove(root.parent)


if __name__ == "__main__":
    main()
~~~

It isn't completely wild. Only one node is away at a time, because three nodes with room for nine replicas can't lose two and still hold five. **Chaos has to stay within what you promised.** Otherwise it finds "bugs" that nobody can fix.

The seed fixes what happens and when. It doesn't fix how the threads and processes on your machine take turns. So a seed that fails once may pass the next time, and you have to learn all you can from the first failure. That's why a failed run leaves its directory in `/tmp`, with all logs.

~~~bash
lab/scope.sh python3 lab/chaos.py
~~~

Run it a few times. It may pass for you. It didn't for the reference.

### Step 2: A question without an answer

~~~text
seed 5
   0.0  freeze node b
   1.7  kill orchd
   1.7  b is back
   2.8  plug node a
   5.1  orchd is back
   6.8  a is back
   7.6  freeze node c
   8.3  stick web-smm3e3
   9.0  roll out v2
   9.3  c is back
  10.4  crash web-34zhbh
  11.0  crash web-37dfo4
  12.8  stick web-37dfo4
  14.0  kill orchd
  15.1  plug node b
  17.0  b is back
  17.3  orchd is back
  17.6  freeze node c
  20.0  stick web-bra4ws
  20.7  c is back
  21.8  plug node a
  22.9  kill orchd
  24.2  orchd is back
  25.4  a is back
  25.5  stick web-34zhbh
  26.7  plug node c
  28.8  crash web-37dfo4
  28.9  c is back
  29.2  crash web-pggf6j
  30.1  quiet: as it was asked for after 0.0 s
3500 requests: p50 1.8 ms, p99 3.2 ms, slowest 3002.0 ms
   2451  v2
   1048  v1
      1  FAILED: 502 Bad Gateway
events: 1 rollout, 4 crash, 4 stick, 4 plug, 3 freeze, 3 orchd
FAILED: requests were lost
~~~

One request of 3,500 failed, although it was a `GET`, and two of five replicas were ready all the time. What did the door say?

~~~text
2026/12/25 23:08:49 GET web.localhost:39337/: dial tcp 127.0.1.1:20005: connect: connection refused
~~~

That's the moment when node a lost its power. `orchd`'s log says that three of the five replicas were there. The door tried one, was refused, tried the second, was refused, tried the third, and had used up its three tries. All three were on the dead node.

Each part did what it should. `pack` is allowed to put three on one node, and three tries sounded generous. Together, they lose a request. A test for it:

<!-- edit: control/door/door_test.go -->
~~~go
			t.Fatalf("%d %s", w.Code, w.Body)
		}
~~~

Replace it with:

~~~go
			t.Fatalf("%d %s", w.Code, w.Body)
		}
	}
}

func TestADeadNodeCanHaveMostOfThem(t *testing.T) {
	list := []cluster.Endpoint{endpoint("good", says(t, "good"))}
	for i := range 5 {
		dead := says(t, "")
		list = append(list, endpoint(fmt.Sprint("dead", i), dead))
		dead.Close()
	}
	for range 20 {
		d := New() // one that doesn't know yet who's dead
		d.Update(list)
		if w := ask(d, "GET", nil); w.Code != 200 {
			t.Fatalf("one of six is well, and the answer was %d %s", w.Code, w.Body)
		}
~~~

And the fix. A refused connection has cost nobody anything, so why count it? The limit is there for replicas that *took* the request and then didn't answer:

<!-- edit: control/door/door.go -->
~~~go
	answerLimit = 3 * time.Second
	// tries is how many replicas we ask before we give up.
	tries = 3
~~~

Replace it with:

~~~go
	answerLimit = 3 * time.Second
	// tries is how many replicas may take the same request, and then not answer it.
	tries = 3
~~~

<!-- edit: control/door/door.go -->
~~~go
	why := errNobody
	for range tries {
		r := d.take(service, tried)
~~~

Replace it with:

~~~go
	why := errNobody
	for asked := 0; asked < tries; {
		r := d.take(service, tried)
~~~

<!-- edit: control/door/door.go -->
~~~go
		if errors.As(err, &dial) && dial.Op == "dial" {
			continue // it has never seen the request
		}
		// It may have done what we asked, and then died. Asking again is only right for a question.
~~~

Replace it with:

~~~go
		if errors.As(err, &dial) && dial.Op == "dial" {
			continue // it has never seen the request, so this didn't count
		}
		asked++
		// It may have done what we asked, and then died. Asking again is only right for a question.
~~~

### Step 3: Four containers in a node for three

~~~text
  11.6  freeze node c
  13.7  roll out v1
FAILED: node a has 4 containers of 128 MB
~~~

This is worse, because it was a promise about *always*. `room` adds up what we gave a node and what it still reports. What could be missing from both?

Look at the times. A rollout began while another repair was going on:

~~~text
  orchd                                       node a
    │ web-7 goes to node a                       │
    │◀── "I have 1 and 2" ───────────────────────│
    │─── "you should have 1, 2 and 7" ──────────▶│ starts web-7
    │ v1 again: web-7 isn't wanted any more      │
    │ room on a: 1 and 2. So web-9 fits!         │
    │◀── "I have 1, 2 and 7" ────────────────────│
~~~

For 200 ms, web-7 exists, and `orchd` knows nothing about it. It isn't in the state any more, and it isn't in a report yet. That's lesson 03's pattern for the last time: node a didn't *say* that it has web-7, and we took that for "it doesn't".

The test needs that exact moment, and in the made-up world you can have it:

<!-- edit: control/cluster/cluster_test.go -->
~~~go

func TestWhatDoesNotFitWaits(t *testing.T) {
~~~

Replace it with:

~~~go

func TestWhatWasSentTakesRoomToo(t *testing.T) {
	w := newWorld(t, "a")
	full := web
	full.Replicas = 5
	w.apply(full)
	w.ticks(2) // the node has just been told to start five, and hasn't said yet that it did
	if err := w.Delete("web"); err != nil {
		t.Fatal(err)
	}
	full.Name = "shop"
	w.apply(full)
	for range 5 {
		if err := w.Step(); err != nil {
			t.Fatal(err)
		}
	}
	w.ticks(10) // tick fails if there's ever too much on a node
	w.want(5)
}

func TestWhatDoesNotFitWaits(t *testing.T) {
~~~

The fix is to remember what we've just told it:

<!-- edit: control/cluster/cluster.go -->
~~~go
			list = append(list, r)
		}
~~~

Replace it with:

~~~go
			list = append(list, r)
			if _, ok := n.reports[r.ID]; !ok {
				// It's about to start this one, and can only tell us next time.
				n.reports[r.ID] = Report{ID: r.ID, State: "sent", Size: r.Size}
			}
		}
~~~

The next report replaces this entry, whatever it says. So nothing can go stale.

This bug has been there since lesson 03, and every test since then ran past it. The world in our tests checks after every tick that no node has too much, but in a tick, everybody always took turns in the same order.

~~~bash
go -C control vet ./... && go -C control test -race ./...
~~~

<!-- run: test -z "$(gofmt -l control)" && go -C control vet ./... && go -C control test -race ./... -->

### Step 4: Chaos that asked for too much

This one hid for longer. Dozens of runs passed, and then one failed on a machine in CI. Here is its end, without the crashes and rollouts:

~~~text
seed 4109
  22.1  freeze node c
  25.4  c is back
  25.9  kill orchd
  27.4  plug node b
  27.5  orchd is back
  28.5  kill orchd
  29.4  b is back
  31.1  plug node a
  31.2  orchd is back
4500 requests: p50 1.0 ms, p99 3.0 ms, slowest 2589.4 ms
    120  FAILED: 502 Bad Gateway
~~~

Never more than one node away, so nothing should be lost. Before you read on, write down for each line which nodes have containers.

You can't wait for dice to show you that again. So **plan the same faults** and count the containers on each node:

~~~text
                               orchd stays      orchd is away
c was frozen, and is back      a 3, b 2, c 0    a 3, b 2, c 0
b lost its power, and is back  a 3, b 2, c 0    a 3, b 0, c 0
a loses its power              0 of 1,600 lost  59 of 1,600 lost
~~~

While c was frozen, its replicas moved to a and b. Then b lost its power and came back **empty**. An agent that has just started knows nothing. It asks `orchd` what to run, and `orchd` wasn't there. So b was back, and still as good as away. Then a went, with the last three.

Whose bug is that? We promised to survive the loss of one node. Here a second one was lost before the first was repaired, and the one who repairs was away too. No answer was left to give. The chaos script counted nodes with power, and it should have counted **who can still answer**.

It's tempting to change a check until it's quiet, so ask two things first. Can you say exactly which promise it asked for that you never made? And does the planned run show that this is the whole reason? Here it does: the same three faults lose nothing if `orchd` stays.

Now the script asks the replicas themselves, because `orchd` may be away, or may still believe in a node that's just been lost:

<!-- edit: lab/chaos.py -->
~~~python
import time
from pathlib import Path
~~~

Replace it with:

~~~python
import time
import urllib.request
from pathlib import Path
~~~

<!-- edit: lab/chaos.py -->
~~~python
        self.count = dict.fromkeys(EVENTS, 0)
~~~

Replace it with:

~~~python
        self.count = dict.fromkeys(EVENTS, 0)
        self.listed: list[dict] = []  # the ready replicas, when orchd last told us
~~~

<!-- edit: lab/chaos.py -->
~~~python
    def event(self, what: str) -> None:
        """Lets one thing happen, unless it's too much at once: one node, and orchd, may be away."""
~~~

Replace it with:

~~~python
    def serving(self) -> dict[str, str]:
        """The replicas that answer when we ask them ourselves, and their nodes."""
        if ready := [r for r in self.lab.replicas() if r["report"]["state"] == "ready"]:
            self.listed = ready
            time.sleep(0.2)  # by now, the door has the same list
        return {r["id"]: r["node"] for r in self.listed if _well(r["report"]["address"])}

    def event(self, what: str) -> None:
        """Lets one thing happen, unless it's too much at once: one node, and orchd, may be away,
        and somebody has to be left who can answer."""
~~~

<!-- edit: lab/chaos.py -->
~~~python
        if what in ("plug", "freeze") and len(nodes) < len(self.lab.nodes):
            return
~~~

Replace it with:

~~~python
        if what in ("plug", "freeze"):
            serving = set(self.serving().values())
            nodes = [n for n in nodes if serving - {n}] if not away & set(self.lab.nodes) else []
            if not nodes:
                return
~~~

<!-- edit: lab/chaos.py -->
~~~python
        if what in ("crash", "stick") and not ready:
            return
~~~

Replace it with:

~~~python
        if what in ("crash", "stick") and (not ready or len(self.serving()) < 2):
            return
~~~

<!-- edit: lab/chaos.py -->
~~~python
def _read(file: Path) -> str:
~~~

Replace it with:

~~~python
def _well(address: str) -> bool:
    try:
        with urllib.request.urlopen(f"http://{address}/healthz", timeout=0.3):
            return True
    except OSError:
        return False


def _read(file: Path) -> str:
~~~

Give the old script the planned faults and let it choose a node, and it takes a. The new one leaves a alone. With only `plug` and `orchd` as faults, the old script lost 602 of 2,500 requests with one of ten seeds. The new one lost none with the same ten.

What's left is a real limit, and it belongs in your `DESIGN.md`: a node that restarts while `orchd` is away stays empty until `orchd` is back. What would the agent have to keep on its disk to do better, and what could go wrong if that list is old?

### Step 5: Again

~~~bash
lab/build.sh
lab/scope.sh python3 lab/chaos.py --only rollout --method POST
for i in 1 2 3; do lab/scope.sh python3 lab/chaos.py || break; done
~~~

<!-- run: lab/build.sh && lab/scope.sh python3 -B lab/chaos.py --only rollout --method POST --seconds 10 && lab/scope.sh python3 -B lab/chaos.py --seconds 15 -->

The end of the first run, with a new version about every second:

~~~text
3500 requests: p50 1.6 ms, p99 2.6 ms, slowest 6.6 ms
   1857  v2
   1643  v1
events: 24 rollout
ok: nothing is left
~~~

And one with everything:

~~~text
seed 10
   0.0  freeze node b
   0.7  b is back
   1.3  crash web-oyjtob
   3.0  kill orchd
   3.3  plug node a
   5.3  a is back
   7.2  orchd is back
   7.4  roll out v2
   7.9  stick web-mnq6qj
   9.7  stick web-v6wsps
  11.1  crash web-e4pv4l
  13.1  freeze node c
  13.4  crash web-pvezfj
  14.5  crash web-z4fdwu
  15.3  c is back
  15.6  plug node c
  16.4  c is back
  16.9  crash web-jfgnkt
  17.2  plug node c
  19.1  c is back
  20.5  roll out v1
  21.8  stick web-hmkuq6
  22.2  roll out v2
  24.2  crash web-yoawlv
  26.2  plug node b
  27.2  roll out v1
  27.8  b is back
  28.0  kill orchd
  30.8  orchd is back
  32.8  quiet: as it was asked for after 2.0 s
3500 requests: p50 1.6 ms, p99 2.5 ms, slowest 2169.5 ms
   2048  v2
   1452  v1
events: 4 rollout, 6 crash, 3 stick, 4 plug, 2 freeze, 2 orchd
ok: nothing is left
~~~

The reference did that with ten seeds: 198 faults and 35,000 questions, and every one of them got an answer. The slowest took 3 seconds. That's how long the door waits for a frozen replica before it asks another one.

### Step 6: What we don't promise

Now the same with `POST`s, which the door may not send twice:

~~~bash
lab/scope.sh python3 lab/chaos.py --method POST --seed 5
~~~

~~~text
3500 requests: p50 1.6 ms, p99 2.5 ms, slowest 3002.4 ms
   2489  v2
   1006  v1
      5  FAILED: 502 Bad Gateway
events: 1 rollout, 4 crash, 5 stick, 4 plug, 3 freeze, 3 orchd
FAILED: requests were lost
~~~

These requests were in progress on a replica at the very moment when it crashed, lost its power or froze. Nobody can say whether they were done, so the client gets a `502` and has to decide. **Chaos doesn't have to end with zero. It has to end with a number that you can explain.**

## Break it

Break the check instead of the system. In `check_room`, count all the groups and not only the ones with something in them: `boxes = len(list((self.lab.groups / node).glob("box-*")))`. The first version of this script did that.

If you run it a few times, it may report too many containers, although everything is fine. When `rb` is killed, its empty group stays until the next `rb` on that node clears it away. That's how it's meant to be.

The end of the script made the same mistake for longer. It waited for every group to go, and that failed only if you deleted the app while a killed replica was waiting for its next start: once in many runs. Now `end` counts what's running, and only after a new container on each node must no group be left.

A check that cries wolf is worse than none. After the third false alarm, you'd no longer look at the fourth, and that one could be step 3's.

## Check it

- Both new tests fail without their fix and pass with it.
- `chaos.py --only rollout --method POST` ends with `ok: nothing is left`.
- Three runs in a row with everything do, too.
- You can say which promise seed 4109 asked for that nobody had made.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `FAILED: waited 40 s for: everything as it was asked for` | The run left its directory in `/tmp/chaos-…`. Begin with `lab/orchd.log`: which replica was the last to get a place? |
| `FAILED: requests were lost` | Find the time in `lab/door.log`, and look for the fault just before it. `GET` failures are bugs, and `POST` failures need an explanation |
| `FAILED: node … runs one container, and has files of 2` | `rb`'s sweep from Cloud 05 lesson 06 didn't run or failed |
| Everything is slow, and replicas restart on their own | The machine has too few free processors. Close other programs |

Next: [Measure it and write it down](07-measure-it-and-write-it-down.md).
