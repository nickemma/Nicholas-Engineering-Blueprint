# 05 Break everything at once

> Stream processor capstone · Time: ~6 h · Builds on: 04

## The problem

Every lesson so far broke one thing and looked at what happened. A bad day isn't like that. A broker dies while another one is cut off, and the meter that should take over has been frozen for two seconds. There are too many such combinations to write a test for each.

So you'll let a program choose them.

## The mental model

~~~text
 for 12 seconds, at random:
    kill a broker · freeze a broker · cut a broker off from metad (its clients still reach it)
    kill a metadata peer · kill a meter and hire another · freeze a meter
 meanwhile: 300,000 reports come in, and meters turn them into bills
 then: heal everything, wait, and ask four questions
~~~

| Question | What it proves |
|---|---|
| Did every producer get all its answers? | No numbers are missing, so nothing that was promised is gone |
| Are all copies equal, to the last byte? | Nobody kept a past of its own |
| Is each revision of each total there once, in order? | Nothing was done twice, or left out |
| Is the bill what it should be? | All of it together |

## The pattern

**Ask at the end, when it's quiet, and ask for everything.** While faults are going on, nearly every answer is allowed: errors, waiting, no leader. That's why a chaos run needs a truth that doesn't come from the system itself. Here it's the program that makes the reports. It adds up the bill in its own memory, and never asks the brokers.

**A seed repeats the plan, and not the run.** The same seed gives the same faults in the same order. But when exactly the kernel stops a process is another matter. So a seed that failed once may pass next time. That doesn't mean that it's fixed.

## Build it

### Step 1: Reports that take their time

All reports in one second would be over before the first fault. Now they can be spread, and each partition has a producer of its own:

<!-- file: stream/examples/reports.rs -->
~~~rust
//! reports ADDRESSES COUNT [SECONDS]: eight machines report what twenty tenants use in six hours. Prints
//! the bill as it should be, one line for each tenant and hour. Takes its time if you want.

use std::{collections::BTreeMap, env, io, thread, time::Duration};

use klog::crc::crc32c;
use stream::{
    batch::Record,
    cluster::Cluster,
    meter::{Layout, report},
    producer::Producer,
};

const HOUR: u64 = 3_600_000;

fn main() -> io::Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    let number = |text: &String| text.parse::<u64>().map_err(io::Error::other);
    let (addresses, count, seconds) = match &args[..] {
        [addresses, count] => (addresses, number(count)?, 0),
        [addresses, count, seconds] => (addresses, number(count)?, number(seconds)?),
        _ => return Err(io::Error::other("usage: reports ADDRESSES COUNT [SECONDS]")),
    };
    let cluster = Cluster::parse(addresses)?;
    let partitions = Layout::of(&cluster)?.reports;

    let (mut random, mut bill) = (1u64, BTreeMap::new());
    let mut below = |limit| {
        random = random
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1);
        (random >> 33) % limit
    };
    let mut lines = vec![Vec::new(); partitions as usize];
    for n in 0..count {
        // Up to two minutes out of order.
        let time = n * 6 * HOUR / count + below(120_000);
        let (tenant, amount) = (format!("tenant-{}", below(20)), below(100) + 1);
        *bill
            .entry(format!("{tenant}@{}", time / HOUR * HOUR))
            .or_insert(0) += amount;
        let partition = crc32c(tenant.as_bytes()) % partitions;
        lines[partition as usize].push((tenant, report(below(8), time, amount)));
    }
    // Each partition has a producer of its own, and all of them send at the same time.
    thread::scope(|scope| {
        let send = |(partition, mut lines): (u32, Vec<(String, String)>)| {
            // Much later, every machine has nothing more to report. That closes all windows.
            let last = (0..8).map(|source| ("end".to_string(), report(source, 100 * HOUR, 0)));
            lines.extend(last);
            let mut producer = Producer::new(cluster.clone(), Duration::from_secs(60))?;
            producer.partition = partition;
            let parts = lines.chunks(200);
            let pause = Duration::from_secs(seconds) / parts.len() as u32;
            for part in parts {
                let records = part.iter().map(|(key, value)| Record {
                    key: key.as_bytes(),
                    value: Some(value.as_bytes()),
                });
                producer.send(&records.collect::<Vec<_>>())?;
                thread::sleep(pause);
            }
            Ok(())
        };
        let threads: Vec<_> = (0..)
            .zip(lines)
            .map(|part| scope.spawn(move || send(part)))
            .collect();
        let results = threads.into_iter().map(|t| t.join().expect("a producer"));
        results.collect::<io::Result<()>>()
    })?;
    for (key, amount) in bill {
        println!("{key} {amount}");
    }
    Ok(())
}
~~~

### Step 2: The faults

<!-- edit: lab/streams.py -->
~~~python

import hashlib
import json
import os
import signal
import subprocess
~~~

Replace it with:

~~~python

import collections
import hashlib
import json
import os
import random
import signal
import socket
import socketserver
import subprocess
~~~

<!-- edit: lab/streams.py -->
~~~python
sys.path.insert(0, str(Path(os.environ["BLUEPRINT_ROOT"]) / "2-core/07-distributed-systems-fundamentals/gate"))
from verify import Cluster  # noqa: E402
~~~

Replace it with:

~~~python
sys.path.insert(0, str(Path(os.environ["BLUEPRINT_ROOT"]) / "2-core/07-distributed-systems-fundamentals/gate"))
from verify import Cluster, Proxy  # noqa: E402
~~~

<!-- edit: lab/streams.py -->
~~~python

class Streams:
~~~

Replace it with:

~~~python

class Wire(socketserver.BaseRequestHandler):
    """Passes one connection on to a peer of the metadata group, unless its broker is cut off."""

    def handle(self):
        if self.server.cut.is_set():
            return
        try:
            with socket.socket(socket.AF_UNIX) as peer:
                peer.settimeout(2)
                peer.connect(self.server.target)
                # A request is one piece with its length in front, and the answer ends with it.
                data = self.request.recv(65536)
                peer.sendall(data)
                while data := peer.recv(65536):
                    self.request.sendall(data)
        except OSError:
            pass


class Streams:
~~~

<!-- edit: lab/streams.py -->
~~~python
        self.metad.__enter__()
        sockets = ",".join(str(self.metad.sock(peer)) for peer in self.metad.ids)
        self.brokers = [
            Broker(self.work, n, self.port + n - 1, f"metad={sockets}", *self.options) for n in (1, 2, 3)
        ]
        until("the first leaders", lambda: self.view()["partitions"])
        return self
~~~

Replace it with:

~~~python
        self.metad.__enter__()
        self.wires, self.brokers = [], []
        try:
            self.begin()
        except BaseException:
            self.__exit__()  # Or the metadata group would run forever.
            raise
        return self

    def begin(self):
        for number in (1, 2, 3):
            cut, sockets = threading.Event(), []
            for peer in self.metad.ids:
                wire = Proxy(str(self.work / f"wire-{number}-{peer}"), Wire)
                wire.cut, wire.target = cut, str(self.metad.sock(peer))
                threading.Thread(target=wire.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()
                self.wires.append(wire)
                sockets.append(wire.server_address)
            options = [f"metad={','.join(sockets)}", *self.options]
            broker = Broker(self.work, number, self.port + number - 1, *options)
            broker.cut = cut
            self.brokers.append(broker)
        until("the first leaders", lambda: self.view()["partitions"])
~~~

<!-- edit: lab/streams.py -->
~~~python
            broker.kill()
        return self.metad.__exit__(None, None, None)
~~~

Replace it with:

~~~python
            broker.kill()
        for wire in self.wires:
            wire.shutdown()
            wire.server_close()
        return self.metad.__exit__(None, None, None)
~~~

<!-- edit: lab/streams.py -->
~~~python

    def __init__(self, *command, lines=()):
        self.process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.lines = []
        self.reader = threading.Thread(target=self.read)
~~~

Replace it with:

~~~python

    everyone = []

    def __init__(self, *command, lines=()):
        self.process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.lines = []
        Watched.everyone.append(self.process)
        self.reader = threading.Thread(target=self.read)
~~~

<!-- edit: lab/streams.py -->
~~~python

def main():
~~~

Replace it with:

~~~python

def chaos(work, port):
    seed, seconds = int(os.environ.get("SEED", "1")), int(os.environ.get("SECONDS", "12"))
    rng = random.Random(seed)
    with Streams(work, port, "partitions=5", "session=1500", "segment=300000") as cluster:
        everyone = ",".join(broker.address for broker in cluster.brokers)
        reports = Watched(BIN / "examples/reports", everyone, "300000", str(seconds))
        workers, everybody = [], []

        def hire():
            workers.append(Watched(BIN / "meter", everyone))
            everybody.append(workers[-1])

        def freeze(process, rest):
            process.send_signal(signal.SIGSTOP)
            return rest, lambda: process.send_signal(signal.SIGCONT)

        def kill_broker(broker, rest):
            broker.kill()
            return rest, broker.start

        def cut_off(broker, rest):
            broker.cut.set()
            return rest, broker.cut.clear

        def kill_peer(peer, rest):
            cluster.metad.stop(peer, force=True)
            return rest, lambda: cluster.metad.start(peer)

        def fire(rest):
            worker = workers.pop(rng.randrange(len(workers)))
            worker.process.kill()
            return rest, hire

        hire(), hire()
        # Each fault says how to end it, and when. Several can be there at the same time, but
        # nobody gets two at once.
        busy, counts, started = {}, collections.Counter(), time.monotonic()
        while time.monotonic() - started < seconds:
            time.sleep(rng.uniform(0.2, 0.8))
            for victim, (end, heal) in list(busy.items()):
                if time.monotonic() > end:
                    heal()
                    del busy[victim]
            kind = rng.choice(["kill", "freeze", "cut off", "kill a peer", "fire", "freeze a meter"])
            rest, number = rng.uniform(0.3, 3), rng.randint(1, 3)
            broker = cluster.brokers[number - 1]
            victim = {"kill a peer": f"peer {number}", "fire": "meter", "freeze a meter": "meter"}.get(
                kind, f"broker {number}")
            if victim in busy:
                continue
            wait, heal = {
                "kill": lambda: kill_broker(broker, rest),
                "freeze": lambda: freeze(broker.process, rest),
                "cut off": lambda: cut_off(broker, rest),
                "kill a peer": lambda: kill_peer(number, rest),
                "fire": lambda: fire(rest),
                "freeze a meter": lambda: freeze(rng.choice(workers).process, rest),
            }[kind]()
            busy[victim] = time.monotonic() + wait, heal
            counts[kind] += 1
        for _, heal in busy.values():
            heal()
        print(f"seed {seed}: " + ", ".join(f"{count} × {kind}" for kind, count in sorted(counts.items())))

        # Now everything is quiet, and everything must be right.
        reports.finish()
        assert reports.process.returncode == 0, "the reports gave up"
        for partition in range(6):
            cluster.in_sync(1, 2, 3, partition=partition)
        # One meter does what's left. The others must be gone for a session before that, or it
        # would get only a part of the work, and stop when that part is done.
        for worker in workers:
            worker.stop()
        time.sleep(2)
        Watched(BIN / "meter", everyone, "stop").finish()
        epochs = [p["epoch"] for p in cluster.view()["partitions"]]
        until("equal files", lambda: all(
            len({broker.digest(name) for broker in cluster.brokers}) == 1 for name in (0, 1, 2, 3, 4, "positions")))
        print(f"{sum(epochs) - len(epochs)} changes of leaders, {len(everybody)} meters hired, all copies equal")
        fenced = sum("belongs to owner" in line for one in everybody for _, line in one.lines)
        print(f"{fenced} times, a meter heard that it had been replaced")
        check_bill(dict(line.split() for _, line in reports.lines), totals(cluster, everyone, 3))


def main():
~~~

<!-- edit: lab/streams.py -->
~~~python
        try:
            {"leaders": leaders, "clients": clients, "meters": meters}[mode](Path(work), port)
        finally:
            for process in started:
                if process.poll() is None:
~~~

Replace it with:

~~~python
        try:
            {"leaders": leaders, "clients": clients, "meters": meters, "chaos": chaos}[mode](Path(work), port)
        finally:
            for process in started + Watched.everyone:
                if process.poll() is None:
~~~

Look at two things:

- **`Wire`** sits between each broker and the metadata group. A broker whose wires are cut is the most interesting patient of all: it's healthy, its clients reach it, and it believes that everything is as before.
- **Every fault returns its cure,** and the time when it's due. So several can overlap, and at the end all of them are healed, whatever happened.

~~~bash
cargo build --release --bins --examples --manifest-path stream/Cargo.toml
SEED=1 python3 -B lab/streams.py chaos
~~~

<!-- run: cargo fmt --manifest-path stream/Cargo.toml --check && cargo clippy --quiet --manifest-path stream/Cargo.toml --all-targets -- -D warnings && cargo build --quiet --release --bins --examples --manifest-path stream/Cargo.toml && SEED=1 METAD=$PWD/bin/metad METAD_WAL_WRITER=$PWD/klog/target/debug/metad-wal python3 -B lab/streams.py chaos | tee /dev/stderr | grep -q "140 expected, 0 wrong" -->

~~~text
seed 1: 3 × cut off, 4 × fire, 1 × freeze, 3 × kill, 5 × kill a peer
8 changes of leaders, 6 meters hired, all copies equal
1 times, a meter heard that it had been replaced
140 totals told, 140 expected, 0 wrong
~~~

It takes about half a minute. Try other seeds, and `SECONDS=25` for a longer one. The reference ran 15 seeds, and all of them ended with the right bill.

Two of them didn't at first. 66 totals were *missing*, and none was wrong. Where would you have looked?

<details>
<summary>Answer</summary>

In the harness. At the end it started one last meter, to do what was left, and stopped the others when that one was done. But the last meter only got *some* of the partitions, because the others were still members of the group. It finished its own part and went home, and the other parts stayed undone.

Missing and wrong are different clues. Wrong totals would have meant that the system had lost something or done it twice. Missing ones only say that somebody hasn't done their work *yet*. Before you search the system for a bug that a new test shows, ask whether the test is right. And the other way round: when the test is fixed, run the same seeds again. If there had been a real bug as well, it would still be there.

</details>

## Break it

Fifteen green runs feel good. What are they worth? You only find out by breaking the system, and looking at whether the chaos notices.

**Leave out `align`,** as in lesson 02:

~~~text
seed 3: 2 × cut off, 4 × fire, 4 × freeze, 1 × freeze a meter, 3 × kill, 3 × kill a peer
AssertionError: waited too long for equal files
~~~

**Count what was sent,** as in lesson 01:

~~~text
Error: Custom { kind: InvalidInput, error: "producer 2024031466741030479 sent batch 186 after 184" }
seed 4: 4 × cut off, 2 × fire, 3 × freeze, 1 × freeze a meter, 4 × kill, 1 × kill a peer
AssertionError: the reports gave up
~~~

Read the first line. The producer's batch was refused, because the one *before* it is missing. That one had been promised. A leader had counted a copy that hadn't written it yet, and died. The numbers from Storage 08, made to find doubles, found a loss.

The reference did this with six bugs from the last lessons. Each cell is one run with another seed or another timing:

| Planted bug | Chaos found it | What else finds it |
|---|---|---|
| No `align` (02) | 4 of 4 | Two tests in `lead` |
| The high mark ignores the copies (01) | 3 of 4 | `nothing_is_promised_or_shown…` |
| Counting what was sent (01) | 2 of 5 | `nothing_is_promised_or_shown…` |
| Read first, then claim (04) | 0 of 3 | `an_old_owner_can_not_slip_in…` |
| Old owners aren't refused (04) | 0 of 3 | Both tests in `meter` |
| Producers aren't forgotten after a cut (02) | 0 of 3 | `a_cut_log_is_as_if…` |

The lower half is the lesson. These three do as much damage as the others, and the chaos walked past them nine times. Each needs two things to meet in the same millisecond, and random faults a second apart nearly never do that. The tests with a hook hit that millisecond every time, but only because somebody had thought of it before.

So you need both. The chaos finds what you *didn't* think of, if the gap is wide enough. The hooks find what you did think of, however narrow it is. And neither can tell you that there's nothing left.

## What it can't do yet

- **The network never lies.** Messages here arrive, or the connection breaks. Between machines they can be slow for minutes, and a cut may work in one direction only.
- **No disk fails, and no power is cut.** `kill -9` loses nothing that was written. You know from Storage 08 how to let a sync fail with `strace`. That would be a good seventh fault.
- **It isn't repeatable.** Storage 02 showed another way: a simulation, where time and network are part of the program. There, a seed repeats every single step.

## Check it

- Three seeds of your own choice end with `0 wrong`.
- You've run the chaos against one broken copy that it finds, and one that it doesn't.
- You can say what each of the four questions at the end would miss if you left out the other three.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `the reports gave up` | A promised batch is missing, see above. Or no leader was there for a whole minute: look at the brokers' `.txt` files |
| `waited too long for equal files` | A copy has another past, or a follower's thread has stopped |
| Totals missing, and none wrong | A meter hasn't finished. Run one by hand with `stop`, and look again |
| `waited too long for (1, 2, 3) in sync` | A broker didn't come back. On a slow machine, give it more than 10 seconds |
| It fails only when other programs are busy | Then you've found something. Note the seed, load the machine, and run it many times |

Next: [Measure it against Kafka](06-measure-it-against-kafka.md).

Read more: [Jepsen's analyses](https://jepsen.io/analyses) work just like this, with better questions, and the paper on [Simple Testing](https://www.usenix.org/conference/osdi14/technical-sessions/presentation/yuan), which found that most catastrophic failures need no more than three nodes and a few ordinary faults.
