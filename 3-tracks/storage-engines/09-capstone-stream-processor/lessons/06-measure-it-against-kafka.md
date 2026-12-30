# 06 Measure it against Kafka

> Stream processor capstone · Time: ~7 h · Builds on: 05

## The problem

It works, and it survives. Is it any good? A number alone doesn't say: 6,000 records a second is much for one thing and little for another. You need something to compare it with, and there's an obvious candidate.

But comparisons are the easiest way to fool yourself. Two systems that do different work can't be compared, and the difference may be in a setting that nobody mentions.

## The mental model

| | Our brokers | Kafka, as it comes | Kafka, told to sync |
|---|---|---|---|
| Copies | 3 | 3 | 3 |
| An answer means | On the *disk* of all copies in sync | In the *memory* of all copies in sync | On the disk of all copies in sync |
| If one machine loses power | Nothing is lost | Nothing is lost | Nothing is lost |
| If all three lose power at once | Nothing is lost | The last seconds are lost | Nothing is lost |

Kafka doesn't sync before it answers. That's no mistake but a decision: three machines rarely lose power in the same moment, so three memories are safe enough for most. You decided otherwise. So there are two fair questions. How do both do in their own way? And how do both do when they make the same promise?

| Term | Meaning here |
|---|---|
| **Closed loop** | Each producer waits for its answer before it sends the next batch. So more producers mean more load, and nobody is overrun |
| **Floor** | What it would cost at least. Here: one sync on this disk |

## The pattern

**The same work, the same promise, the same machine, one after the other.** Then say what's different anyway. Here a lot is: Kafka runs in Java, has transactions, security and thousands of settings, and serves many more clients than yours. The comparison is good for one thing: to find out whether your numbers are plausible, and where to look.

## Build it

### Step 1: A load for ours

<!-- file: stream/examples/load.rs -->
~~~rust
//! load ADDRESSES PARTITIONS PRODUCERS RECORDS SECONDS: every producer sends a batch, waits
//! until all copies in sync have it, and sends the next one. What it does in the first second
//! doesn't count. Prints records per second, and how long half and 99% of the batches took.

use std::{
    env, io, thread,
    time::{Duration, Instant},
};

use stream::{batch::Record, cluster::Cluster, producer::Producer};

const WARM: Duration = Duration::from_secs(1);

fn main() -> io::Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    let [addresses, numbers @ ..] = &args[..] else {
        return Err(io::Error::other("usage: see the first lines of load.rs"));
    };
    let cluster = Cluster::parse(addresses)?;
    let numbers = numbers.iter().map(|text| text.parse::<u64>());
    let numbers: Vec<_> = numbers
        .collect::<Result<_, _>>()
        .map_err(io::Error::other)?;
    let [partitions, producers, records, seconds] = numbers[..] else {
        return Err(io::Error::other("usage: see the first lines of load.rs"));
    };

    let time = Duration::from_secs(seconds);
    let started = Instant::now();
    let produce = &|number: u64| -> io::Result<Vec<Duration>> {
        let mut producer = Producer::new(cluster.clone(), Duration::from_secs(10))?;
        producer.partition = (number % partitions) as u32;
        let record = Record {
            key: b"tenant-7",
            value: Some(&[b'x'; 92]),
        };
        let batch = vec![record; records as usize];
        let mut waits = Vec::new();
        while started.elapsed() < WARM + time {
            let sent = Instant::now();
            producer.send(&batch)?;
            if started.elapsed() > WARM {
                waits.push(sent.elapsed());
            }
        }
        Ok(waits)
    };
    let mut waits = thread::scope(|scope| {
        let threads: Vec<_> = (0..producers)
            .map(|number| scope.spawn(move || produce(number)))
            .collect();
        let results = threads.into_iter().map(|t| t.join().expect("a producer"));
        results.collect::<io::Result<Vec<_>>>()
    })?
    .concat();
    waits.sort();
    let at = |share: f64| waits[(waits.len() as f64 * share) as usize].as_secs_f64() * 1e3;
    let rate = waits.len() as f64 * records as f64 / time.as_secs_f64();
    println!("{rate:.0} {:.1} {:.1}", at(0.5), at(0.99));
    Ok(())
}
~~~

100 records of 100 bytes in each batch, three partitions with leaders on three brokers. The first second doesn't count.

### Step 2: The same load for Kafka

You know `franz-go` from [Event streams](../../../shared-units/event-streams/README.md). It goes into the Go module:

<!-- file: go.mod -->
~~~text
module switchyard/metad

go 1.26.0

require (
	github.com/anishathalye/porcupine v1.3.1
	github.com/twmb/franz-go v1.22.1
	github.com/twmb/franz-go/pkg/kadm v1.19.0
)

require (
	github.com/klauspost/compress v1.20.0 // indirect
	github.com/pierrec/lz4/v4 v4.1.30 // indirect
	github.com/twmb/franz-go/pkg/kmsg v1.14.0 // indirect
)
~~~

<!-- file: go.sum -->
~~~text
github.com/anishathalye/porcupine v1.3.1 h1:fBZ4/NGNPnIDdd6xNtrNk9/GiEQ0L4FO5+scINN+t0E=
github.com/anishathalye/porcupine v1.3.1/go.mod h1:WM0SsFjWNl2Y4BqHr/E/ll2yY1GY1jqn+W7Z/84Zoog=
github.com/klauspost/compress v1.20.0 h1:a3C1ke2ohxFymNlb2HWAHjDeKCI90scRskErZkR0ezA=
github.com/klauspost/compress v1.20.0/go.mod h1:LUdAzn7YLVvxLpc7y3V1m40wESHTgc1422pwwBSKYuI=
github.com/pierrec/lz4/v4 v4.1.30 h1:cchX8N2DVP668WkElI9QMwVyoNabLkq1LofDHFeIrdg=
github.com/pierrec/lz4/v4 v4.1.30/go.mod h1:EoQMVJgeeEOMsCqCzqFm2O0cJvljX2nGZjcRIPL34O4=
github.com/twmb/franz-go v1.22.1 h1:J7Xixbb7k0Itl39eaBot5PIblZh9IL3ZKYgo2yzlf40=
github.com/twmb/franz-go v1.22.1/go.mod h1:b2qISbZgMTJRcIsltVqPz4+Bb2Lw/9bN+/Gd0C07kYw=
github.com/twmb/franz-go/pkg/kadm v1.19.0 h1:5Nx/WWFkpNUi8Z55Skxvn9x5HOCjw+BUntSNB1kLglk=
github.com/twmb/franz-go/pkg/kadm v1.19.0/go.mod h1:emmsx5J7YPU9A7UHcSoz0fBMYVmCcJO2etylJeU0VHU=
github.com/twmb/franz-go/pkg/kmsg v1.14.0 h1:gSxrBEKWl3qnsx3QKWol5OEVujuPmIoDkhMt3didFKM=
github.com/twmb/franz-go/pkg/kmsg v1.14.0/go.mod h1:+DPt4NC8RmI6hqb8G09+3giKObE6uD2Eya6CfqBpeJY=
~~~

<!-- file: cmd/kafkaload/main.go -->
~~~go
// Kafkaload does to Kafka what stream/examples/load.rs does to our brokers:
// every producer sends a batch, waits until all copies in sync have it, and
// sends the next one.
//
//	kafkaload BROKERS PARTITIONS PRODUCERS RECORDS SECONDS [flush]
//
// With flush, the brokers sync every batch to disk before they answer, as ours
// do. Without it, they answer when it's in the memory of all copies.
package main

import (
	"bytes"
	"context"
	"fmt"
	"log"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/twmb/franz-go/pkg/kadm"
	"github.com/twmb/franz-go/pkg/kgo"
)

const warm = time.Second

func run(args []string) error {
	if len(args) < 5 {
		return fmt.Errorf("usage: kafkaload BROKERS PARTITIONS PRODUCERS RECORDS SECONDS [flush]")
	}
	brokers := kgo.SeedBrokers(strings.Split(args[0], ",")...)
	var n [4]int
	for i := range n {
		var err error
		if n[i], err = strconv.Atoi(args[i+1]); err != nil {
			return err
		}
	}
	partitions, producers, records, span := n[0], n[1], n[2], time.Duration(n[3])*time.Second
	ctx := context.Background()

	admin, err := kgo.NewClient(brokers)
	if err != nil {
		return err
	}
	defer admin.Close()
	topic := fmt.Sprintf("load-%d", time.Now().UnixNano())
	two, one := "2", "1"
	config := map[string]*string{"min.insync.replicas": &two}
	if len(args) > 5 {
		config["flush.messages"] = &one
	}
	created, err := kadm.NewClient(admin).CreateTopic(ctx, int32(partitions), 3, config, topic)
	if err != nil {
		return err
	}
	if created.Err != nil {
		return created.Err
	}

	started := time.Now()
	waits := make([][]time.Duration, producers)
	failed := make([]error, producers)
	var group sync.WaitGroup
	for number := range producers {
		group.Go(func() {
			// A client of its own for each producer, and it sends at once: the batch is
			// complete already.
			client, err := kgo.NewClient(brokers, kgo.RecordPartitioner(kgo.ManualPartitioner()),
				kgo.RequiredAcks(kgo.AllISRAcks()), kgo.ProducerLinger(0),
				kgo.ProducerBatchCompression(kgo.NoCompression()))
			if err != nil {
				failed[number] = err
				return
			}
			defer client.Close()
			value := bytes.Repeat([]byte("x"), 92)
			for time.Since(started) < warm+span {
				batch := make([]*kgo.Record, records)
				for i := range batch {
					batch[i] = &kgo.Record{Topic: topic, Partition: int32(number % partitions),
						Key: []byte("tenant-7"), Value: value}
				}
				sent := time.Now()
				if err := client.ProduceSync(ctx, batch...).FirstErr(); err != nil {
					failed[number] = err
					return
				}
				if time.Since(started) > warm {
					waits[number] = append(waits[number], time.Since(sent))
				}
			}
		})
	}
	group.Wait()
	for _, err := range failed {
		if err != nil {
			return err
		}
	}
	all := slices.Concat(waits...)
	slices.Sort(all)
	at := func(share float64) float64 {
		return all[int(float64(len(all))*share)].Seconds() * 1000
	}
	fmt.Printf("%.0f %.1f %.1f\n", float64(len(all)*records)/span.Seconds(), at(0.5), at(0.99))
	return nil
}

func main() {
	log.SetFlags(0)
	if err := run(os.Args[1:]); err != nil {
		log.Fatal(err)
	}
}
~~~

Compare the two line by line. Each producer has its own client, no lingering, no compression, and waits for all copies in sync. With `flush`, the topic gets `flush.messages=1`: sync before you answer.

The harness gets four new modes. `bench` and `kafka` measure, and `syncs` draws a picture that you'll need in a moment:

<!-- edit: lab/streams.py -->
~~~python
import random
import signal
~~~

Replace it with:

~~~python
import random
import re
import signal
~~~

<!-- edit: lab/streams.py -->
~~~python
        self.command = [BIN / "logd", self.dir, self.address, f"id={number}", *options]
        self.start()
~~~

Replace it with:

~~~python
        self.command = [BIN / "logd", self.dir, self.address, f"id={number}", *options]
        if "TRACE" in os.environ:
            # On a fast disk a sync is over before anybody else can begin one. Not on this one.
            trace = ["strace", "-f", "--seccomp-bpf", "-ttt", "-T", "-e", "trace=fdatasync",
                     "-e", "inject=fdatasync:delay_enter=5000"]
            self.command = [*trace, "-o", f"{self.dir}.trace", *self.command]
        self.start()
~~~

<!-- edit: lab/streams.py -->
~~~python

def main():
~~~

Replace it with:

~~~python

def syncs(work, port):
    """When does each broker sync, for one batch? Needs strace."""
    os.environ["TRACE"] = "1"
    with Streams(work, port, "partitions=1") as cluster:
        everyone = ",".join(broker.address for broker in cluster.brokers)
        ask(None, "put", lines=[f"n={n}" for n in range(20)], at=everyone)
        time.sleep(0.2)
        leader, calls = cluster.leader(), []
        for broker in cluster.brokers:
            for line in Path(f"{broker.dir}.trace").read_text().splitlines():
                if done := re.search(r"([\d.]+) (?:fdatasync|<\.\.\. fdatasync).* = 0.* <([\d.]+)>", line):
                    end, took = float(done[1]), float(done[2])
                    begin = end if "resumed" not in line else end - took
                    calls.append((begin, took, broker))
        calls.sort(key=lambda call: call[0])
        # The last two batches. Each broker has one sync for each.
        first = calls[-6][0]
        for begin, took, broker in calls[-6:]:
            who = "leader" if broker is leader else f"copy {broker.number}"
            start, length = (begin - first) * 1000, took * 1000
            print(f"{who:<7} {start:5.1f} ms {' ' * round(start * 2)}{'#' * max(round(length * 2), 1)}")
        own = [(begin, begin + took) for begin, took, broker in calls if broker is leader][-15:]
        others = [begin for begin, _, broker in calls if broker is not leader]
        early = sum(any(begin < other < end for other in others) for begin, end in own)
        print(f"in {early} of {len(own)} batches, a copy began before the leader was done")


# How many producers, and how many records in each batch.
LOADS = [(int(n), 100) for n in os.environ.get("PRODUCERS", "1 8 64").split()]


def measure(*command):
    rate, half, most = subprocess.run(command, check=True, capture_output=True, text=True).stdout.split()
    return f"{int(rate):>9,}   {half:>6} ms   {most:>6} ms"


def bench(work, port):
    """What our brokers do when nothing goes wrong."""
    print("producers  records/s     half in      99% in")
    with Streams(work, port, "partitions=3") as cluster:
        everyone = ",".join(broker.address for broker in cluster.brokers)
        for producers, records in LOADS:
            numbers = (3, producers, records, 4)
            print(f"{producers:>9}  {measure(BIN / 'examples/load', everyone, *map(str, numbers))}")


def kafka(work, port):
    """The same work for three Kafka brokers on this machine."""
    names = [f"streams-kafka-{port}-{n}" for n in (1, 2, 3)]
    voters = ",".join(f"{n}@127.0.0.1:{port + 10 + n}" for n in (1, 2, 3))
    try:
        for n, name in zip((1, 2, 3), names):
            data = work / f"kafka-{n}"
            data.mkdir()
            settings = {
                "NODE_ID": n, "PROCESS_ROLES": "broker,controller", "LOG_DIRS": "/data",
                "LISTENERS": f"PLAINTEXT://127.0.0.1:{port + n},CONTROLLER://127.0.0.1:{port + 10 + n}",
                "ADVERTISED_LISTENERS": f"PLAINTEXT://127.0.0.1:{port + n}",
                "LISTENER_SECURITY_PROTOCOL_MAP": "PLAINTEXT:PLAINTEXT,CONTROLLER:PLAINTEXT",
                "CONTROLLER_LISTENER_NAMES": "CONTROLLER", "CONTROLLER_QUORUM_VOTERS": voters,
                "HEAP_OPTS": "-Xms512m -Xmx512m",
            }
            options = [word for key, value in settings.items() for word in ("-e", f"KAFKA_{key}={value}")]
            subprocess.run(
                ["docker", "run", "-d", "--rm", "--network=host", f"--user={os.getuid()}", f"--name={name}",
                 "-v", f"{data}:/data", "-e", "CLUSTER_ID=5L6g3nShT-eMCtK--X86sw", *options, "apache/kafka:4.1.0"],
                check=True, capture_output=True)
        everyone = ",".join(f"127.0.0.1:{port + n}" for n in (1, 2, 3))
        load = [Path("bin/kafkaload"), everyone]
        until("Kafka to answer", lambda: subprocess.run(
            [*load, "3", "1", "1", "1"], capture_output=True).returncode == 0, 60)
        measure(*load, "3", "8", "100", "4")  # A Java program gets faster while it runs.
        for how in ("in memory", "on disk"):
            print(f"Kafka, answers when it's {how} on all copies")
            print("producers  records/s     half in      99% in")
            for producers, records in LOADS:
                flush = ["flush"] if how == "on disk" else []
                print(f"{producers:>9}  {measure(*load, '3', str(producers), str(records), '4', *flush)}")
    finally:
        subprocess.run(["docker", "rm", "-f", *names], capture_output=True)


def main():
~~~

<!-- edit: lab/streams.py -->
~~~python
        try:
            {"leaders": leaders, "clients": clients, "meters": meters, "chaos": chaos}[mode](Path(work), port)
        finally:
~~~

Replace it with:

~~~python
        try:
            {"leaders": leaders, "clients": clients, "meters": meters, "chaos": chaos,
             "syncs": syncs, "bench": bench, "kafka": kafka}[mode](Path(work), port)
        finally:
~~~

~~~bash
cargo build --release --bins --examples --manifest-path stream/Cargo.toml
go build -o bin/kafkaload ./cmd/kafkaload
python3 -B lab/streams.py bench
python3 -B lab/streams.py kafka 29090
~~~

<!-- run: cargo fmt --manifest-path stream/Cargo.toml --check && cargo clippy --quiet --manifest-path stream/Cargo.toml --all-targets -- -D warnings && cargo build --quiet --release --bins --examples --manifest-path stream/Cargo.toml && go vet ./cmd/kafkaload && go build -o bin/kafkaload ./cmd/kafkaload && PRODUCERS="1 8" METAD=$PWD/bin/metad METAD_WAL_WRITER=$PWD/klog/target/debug/metad-wal python3 -B lab/streams.py bench -->

Ours:

~~~text
producers  records/s     half in      99% in
        1      6,100     16.6 ms     27.4 ms
        8     28,250     29.5 ms     41.1 ms
       64    183,300     34.8 ms     47.2 ms
~~~

~~~text
Kafka, answers when it's in memory on all copies
producers  records/s     half in      99% in
        1     26,200      3.7 ms      5.2 ms
        8     57,050     12.7 ms     38.8 ms
       64    198,975     28.9 ms     86.7 ms
Kafka, answers when it's on disk on all copies
producers  records/s     half in      99% in
        1      4,025     23.2 ms     55.7 ms
        8     13,150     56.6 ms    117.0 ms
       64     22,125    294.7 ms    535.0 ms
~~~

"Half in" is the median time for a batch. First, what stands out:

- **Kafka's memory beats our disk** with one producer, by a factor of four. It would be odd if it didn't.
- **With the same promise, ours is ahead,** and with 64 producers by a factor of eight. That isn't because Rust is faster than Java. Kafka syncs once for *every batch*, and in your log a group shares one. Nobody at Kafka has spent much time on this setting, because their documentation advises against using it.
- **Numbers move.** Another run of Kafka in memory gave 326,000 for 64 producers, where this one says 199,000. If you see a difference of 20% somewhere, run it five times before you believe it.

### Step 3: Look for the wait

One producer waits 16.6 ms for each batch. A single sync on this disk takes 4.7. What's happening in the rest of the time? `syncs` starts the brokers under `strace`, sends some batches, and draws when each broker was syncing. `strace` also makes every sync take 5 ms longer, so that you see the order even if your disk is very fast:

~~~bash
python3 -B lab/streams.py syncs
~~~

~~~text
leader    0.0 ms ################
copy 2    9.6 ms                    #################
copy 3    9.9 ms                     ################
leader   20.5 ms                                          #################
copy 2   30.1 ms                                                             ################
copy 3   30.6 ms                                                              ###############
in 0 of 15 batches, a copy began before the leader was done
~~~

Each `#` is half a millisecond. Before you read on: what do you see, and what would you change?

<details>
<summary>Answer</summary>

First the leader syncs, and only when it's done do the copies start. So each batch waits for the disk twice, one time after the other. In `copy`, the leader hands out only what's `safe`, which means synced by itself. That was right for readers. But a follower isn't a reader who believes what it gets. It's another disk.

</details>

(The gaps between the bars look large as well. Those are mostly `strace`: it stops the program for more than half a millisecond at each call that it watches. A tool that shows you *order* may be useless for *durations*. Don't take times from a trace.)

### Step 4: Two disks at the same time

Let the copies have what's *written*, and tell them right after the write:

<!-- edit: stream/src/log.rs -->
~~~rust

    /// The same, but nothing from the offset `limit` on. A batch has to end before it.
    pub fn locate_below(&self, offset: u64, most: u64, limit: u64) -> io::Result<Option<Chunk>> {
        self.exists(offset)?;
~~~

Replace it with:

~~~rust

    /// For other copies: also what's written, but not synced yet.
    pub fn locate_written(&self, offset: u64, most: u64) -> io::Result<Option<Chunk>> {
        self.find(offset, most, u64::MAX, |segment| segment.size)
    }

    /// The same, but nothing from the offset `limit` on. A batch has to end before it.
    pub fn locate_below(&self, offset: u64, most: u64, limit: u64) -> io::Result<Option<Chunk>> {
        self.find(offset, most, limit, |segment| segment.safe)
    }

    fn find(
        &self,
        offset: u64,
        most: u64,
        limit: u64,
        end: impl Fn(&Segment) -> u64,
    ) -> io::Result<Option<Chunk>> {
        self.exists(offset)?;
~~~

<!-- edit: stream/src/log.rs -->
~~~rust
        };
        let mut end = segment.safe;
        if limit < segment.next
~~~

Replace it with:

~~~rust
        };
        let mut end = end(segment);
        if limit < segment.next
~~~

<!-- edit: stream/src/partition.rs -->
~~~rust
            let left = until.saturating_duration_since(Instant::now());
            let found = log.locate(offset, most)?;
            if found.is_some() || left.is_zero() {
~~~

Replace it with:

~~~rust
            let left = until.saturating_duration_since(Instant::now());
            // It may get what we haven't synced ourselves yet. Then both disks work at the same
            // time. The high mark waits for both.
            let found = log.locate_written(offset, most)?;
            if found.is_some() || left.is_zero() {
~~~

<!-- edit: stream/src/writer.rs -->
~~~rust
        drop(log);
        let result = tail.file.sync_data();
~~~

Replace it with:

~~~rust
        drop(log);
        shared.grew.notify_all(); // The other copies can begin while we sync.
        let result = tail.file.sync_data();
~~~

Now the copies can have a batch on disk that the leader hasn't. Two things must still be right, and both are worth a moment of thought:

- **What's promised?** The high mark waits for *all* copies on the list, and the leader is one of them. It counts with what it has synced, and that hasn't changed. So nothing is promised that one of them could still lose.
- **What if the leader loses its power, and comes back shorter than its copies?** It gets a new epoch, because it was started again. The copies ask where the old epoch ended, and take back what's too much. Lesson 02 had this case covered before it could happen.

Both get a test:

<!-- edit: stream/tests/copy.rs -->
~~~rust
    broker::Broker,
    log::Config,
    replica::Role,
    server,
~~~

Replace it with:

~~~rust
    broker::Broker,
    log::{Config, Log},
    replica::{Replica, Role},
    server,
~~~

<!-- edit: stream/tests/copy.rs -->
~~~rust
        until("the copy to catch up", || files(&to) == files(&from));
    }
}
~~~

Replace it with:

~~~rust
        until("the copy to catch up", || files(&to) == files(&from));
    }
}

/// The copies may be quicker than the leader's own disk. Then the leader is the slowest one.
#[test]
fn the_leaders_own_disk_counts_too() {
    let dir = Dir::new("own");
    let log = Log::open(dir.0.join("1"), SMALL).unwrap();
    let mut replica = Replica::new(log);
    let role = Role::Leader {
        in_sync: vec![1, 2],
    };
    replica.become_role(1, 1, role).unwrap();
    replica.take(&mut batch(0), 1).unwrap();
    let (end, tail) = (replica.end(), replica.unsynced());
    assert!(
        replica.locate_written(0, 1000).unwrap().is_some(),
        "copies can begin"
    );
    replica.heard(2, 1, end).unwrap();
    assert_eq!(
        replica.high(),
        0,
        "promised what the leader itself could lose"
    );
    replica.synced(&tail, tail.file.sync_data()).unwrap();
    assert_eq!(replica.high(), end);
}
~~~

<!-- edit: stream/tests/lead.rs -->
~~~rust
}

#[test]
fn a_copy_joins_only_when_it_has_all_that_was_promised() {
~~~

Replace it with:

~~~rust
}

/// The leader lost its power before its own sync, but a copy had the batches already.
#[test]
fn a_copy_that_is_ahead_goes_back() {
    let dir = Dir::new("ahead");
    for (number, count) in [(1, 5), (2, 7)] {
        let mut log = Log::open(dir.0.join(number.to_string()).join("0"), SMALL).unwrap();
        for n in 0..count {
            log.append(&mut batch(7, n, 1), 1, 1).unwrap();
        }
        log.sync().unwrap();
    }
    let (one, two) = (node(&dir.0, 1), node(&dir.0, 2));
    let next = info(1, 2, 2, &[1, 2]);
    one.partition.obey(1, &next, &one.address).unwrap();
    two.partition.obey(2, &next, &one.address).unwrap();
    until("the copy to go back", || files(&one) == files(&two));
    assert_eq!(one.partition.append(batch(9, 0, 1)).unwrap(), 5);
    assert_eq!(files(&one), files(&two));
}

#[test]
fn a_copy_joins_only_when_it_has_all_that_was_promised() {
~~~

~~~bash
cargo test --manifest-path stream/Cargo.toml
cargo build --release --bins --examples --manifest-path stream/Cargo.toml
python3 -B lab/streams.py syncs
python3 -B lab/streams.py bench
~~~

<!-- run: cargo fmt --manifest-path stream/Cargo.toml --check && cargo clippy --quiet --manifest-path stream/Cargo.toml --all-targets -- -D warnings && cargo test --manifest-path stream/Cargo.toml && cargo build --quiet --release --bins --examples --manifest-path stream/Cargo.toml && METAD=$PWD/bin/metad METAD_WAL_WRITER=$PWD/klog/target/debug/metad-wal python3 -B lab/streams.py syncs -->

~~~text
leader    0.0 ms #################
copy 2    0.8 ms   ################
copy 3    1.1 ms   ###############
leader   11.0 ms                       ################
copy 2   11.8 ms                         ###############
copy 3   12.1 ms                         ###############
in 15 of 15 batches, a copy began before the leader was done
~~~

~~~text
producers  records/s     half in      99% in
        1      9,250     10.8 ms     15.7 ms
        8     38,400     20.6 ms     30.4 ms
       64    218,550     29.3 ms     44.8 ms
~~~

| Producers | Before | After | More |
|---|---|---|---|
| 1 | 6,100 | 9,250 | 52% |
| 8 | 28,250 | 38,400 | 36% |
| 64 | 183,300 | 218,550 | 19% |

With many producers it helps less. There, a batch mostly waits for the sync of the group before it, and that hasn't got shorter.

And because this changed replication, run the chaos again, with a few seeds. A faster way to lose data is easy to build.

### Step 5: Explain what's left

10.8 ms is still more than twice 4.7. If you can't explain a number, you don't know what you've measured. Take the disk away, and see what the protocol costs:

~~~bash
PRODUCERS=1 TMPDIR=/dev/shm python3 -B lab/streams.py bench
~~~

~~~text
producers  records/s     half in      99% in
        1     48,750      2.0 ms      2.6 ms
~~~

`/dev/shm` is a file system in memory, where a sync costs nothing. (Only one producer, or your memory fills up.) So all the messages, copies and checksums take 2 ms. And the rest? On this machine, three brokers share *one* disk. Three files that are synced at the same moment took 8.1 ms each on it, where one alone took 4.7. 8.1 and 2 are about 10. That's the number.

On three machines, each broker would have a disk of its own. You'd expect something like 4.7 + 2, plus the network. That's a guess with a reason, and still a guess: nobody has measured it here.

### Step 6: Write down what you claim

Put this into your `DESIGN.md`, with your own numbers:

- **The machine**, the disk, and that all brokers share both.
- **The work:** closed loop, 100 records of 100 bytes, three partitions, three copies.
- **The promise:** on the disk of all copies in sync.
- **Before and after**, and the picture that led there.
- **Kafka's numbers with both promises**, never only one of them.
- **What you didn't measure:** many partitions, large records, readers and writers together, a real network.

Times are for your notes. For the gate, you need targets that hold on any machine, so they're counts:

| Target | Threshold | Here |
|---|---|---|
| Batches in which a copy begins before the leader is done | at least 10 of 15 | 15 of 15, and 0 without the change |
| A new leader after a dead one | within 5 s | 1.5 s |
| Chaos | 0 wrong totals, for the gate's seed | 0 |

## Break it

**Count the leader too early.** If the copies may be ahead of the leader's disk, why not let the leader count what it has *written*? In `settle`, use `self.log.end()` instead of `self.safe` for `me`. Try `bench` with it, and then run the tests in `copy`. What does the failing test say, and which disaster would you need to see the damage in real life?

<details>
<summary>Answer</summary>

`promised what the leader itself could lose`. Two copies have it on disk, so a power cut at the leader alone does no harm. But the copies on the list now mean "all but the leader". If the list is down to the leader and one copy, a batch is promised with only *one* disk behind it. If that one dies while the leader loses its power, the batch is gone. You said two.

</details>

Put it back.

## What it can't do yet

- **One batch at a time from each producer.** Kafka allows five, and for one producer that would help more than anything here.
- **Small reads.** A follower syncs after every answer it gets, however small it is.
- **The 2 ms without a disk** are a lot for a few messages on one machine. `perf` would tell you where they go.

## Check it

- 44 Rust tests pass, and three chaos runs of your choice.
- `syncs` shows overlapping bars, and a copy began early in nearly all batches.
- You can defend each row of your comparison against somebody who knows Kafka well.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `waited too long for Kafka to answer` | The image isn't there (`docker pull apache/kafka:4.1.0`), or one of the ports from 29091 to 29103 is taken. `docker logs` won't help afterwards, because the containers are removed. Run without `--rm` |
| `Permission denied` for a file of `/data` | The container runs with your user ID. With rootless Docker, remove `--user` |
| Times are ten times shorter than here | Your temporary directory is in memory. Check with `df /tmp` |
| `syncs` prints nothing useful | `strace` isn't installed, or it's older than 5.3 |
| Everything is slow and varies a lot | Something else uses the disk. Measure alone |

Next: [Package it and run the gate](07-package-it-and-run-the-gate.md).

Read more: Kafka's documentation on [replication and flushing](https://kafka.apache.org/41/operations/hardware-and-os/), which explains why they don't sync, and Brendan Gregg's [Active Benchmarking](https://www.brendangregg.com/activebenchmarking.html): look at what the system is doing *while* you measure.
