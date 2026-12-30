# 03 Collect the events

## The problem

The events are on a log, and the log forgets them after a few days. So a program has to read them and put them into files, all day long, for years. In that time it'll be killed at every possible point. If it writes and then notes how far it got, it can die in between, and write the same events again. If it notes first and then writes, it can die in between, and events are lost.

In [Event streams](../../../shared-units/event-streams/README.md) a transaction solved this, because the count and the inbox were in the same database. Files have no transactions. What can take their place?

## The mental model

- A **partition** is a list of records, and an **offset** is a place in it. Reading the same offsets again gives the same records.
- So "how far did I get" is one number for each partition. The trouble starts when that number and the data live in *two* places, because then they can disagree.
- **Put the number into the name of the file.** `000000000000-000000004999.jsonl` holds the offsets 0 to 4,999. If the file is there, both are. If it isn't, neither is.
- A file appears under its name in one step if you write it under another name first and then **rename** it.
- After a restart, look at the names. The next offset is the last one plus one.

## The pattern

Keep the position with the data, in the same atomic step. This works for files, for a database table, and, in Part 04, for tables on object storage.

## Build it

### Step 1. Two logs with one shape

The collector needs three things from a log: how many partitions it has, where one ends, and the records from an offset on. We'll write that twice, once for Kafka and once for plain files. The second one starts in no time, so the tests use it. Create `usage/log.py`:

<!-- file: usage/log.py -->
~~~python
"""The log that events arrive on: Kafka if USAGE_KAFKA is set, or else files in data/log."""
import os
import time
import zlib
from pathlib import Path

PARTITIONS = 3


class FileLog:
    """One file for each partition, and one record on each line."""

    def __init__(self, folder="data/log"):
        self.folder = Path(folder)

    def lines(self, partition):
        path = self.folder / f"{partition}.log"
        return path.read_bytes().splitlines() if path.exists() else []

    def end(self, partition):
        return len(self.lines(partition))

    def read(self, partition, offset, limit):
        return self.lines(partition)[offset:offset + limit]

    def recreate(self):
        self.folder.mkdir(parents=True, exist_ok=True)
        for partition in range(PARTITIONS):
            (self.folder / f"{partition}.log").write_bytes(b"")

    def append(self, records):
        files = [open(self.folder / f"{p}.log", "ab") for p in range(PARTITIONS)]
        for key, value in records:
            files[zlib.crc32(key) % PARTITIONS].write(value + b"\n")
        for file in files:
            file.close()


class KafkaLog:
    def __init__(self, brokers, topic):
        self.brokers, self.topic, self.readers = {"bootstrap.servers": brokers}, topic, {}

    def reader(self):
        from confluent_kafka import Consumer
        # The group's name is required, and never used: we don't commit offsets to Kafka.
        # If an offset is gone, that's an error. Never skip ahead in silence.
        return Consumer(self.brokers | {"group.id": "unused", "enable.auto.commit": False, "auto.offset.reset": "error"})

    def end(self, partition):
        from confluent_kafka import TopicPartition
        reader = self.reader()
        end = reader.get_watermark_offsets(TopicPartition(self.topic, partition), timeout=10)[1]
        reader.close()
        return end

    def read(self, partition, offset, limit):
        from confluent_kafka import KafkaException, TopicPartition
        reader, at = self.readers.get(partition, (None, None))
        if at != offset:  # first call, or somebody jumped
            reader = reader or self.reader()
            reader.assign([TopicPartition(self.topic, partition, offset)])
        found = []
        while len(found) < limit:
            messages = reader.consume(limit - len(found), timeout=2)
            for message in messages:
                if message.error():
                    raise KafkaException(message.error())
                found.append(message.value())
            if not messages:
                break
        self.readers[partition] = reader, offset + len(found)
        return found

    def recreate(self):
        from confluent_kafka import KafkaException
        from confluent_kafka.admin import AdminClient, NewTopic
        admin = AdminClient(self.brokers)
        if self.topic in admin.list_topics(timeout=10).topics:
            admin.delete_topics([self.topic])[self.topic].result()
        for _ in range(50):  # Kafka deletes in the background
            try:
                return admin.create_topics([NewTopic(self.topic, PARTITIONS, 1)])[self.topic].result()
            except KafkaException:
                time.sleep(0.2)
        raise RuntimeError(f"can't create {self.topic}")

    def append(self, records):
        from confluent_kafka import Producer
        producer = Producer(self.brokers | {"enable.idempotence": True, "linger.ms": 20})
        for key, value in records:
            producer.produce(self.topic, value, key)
            producer.poll(0)
        if producer.flush(30):
            raise RuntimeError("Kafka didn't confirm every record")


def open_log():
    if brokers := os.environ.get("USAGE_KAFKA"):
        return KafkaLog(brokers, os.environ.get("USAGE_TOPIC", "switchyard-usage"))
    return FileLog()
~~~

- **No consumer group.** Kafka would store our position for us, and then it would live in two places again. We use `assign` with an offset of our own.
- **`"auto.offset.reset": "error"`**: suppose the collector was off for longer than Kafka keeps records. The default would jump to the newest one, and nobody would know. This way it stops and says so.
- Both logs pick the partition from the CRC-32 of the key, as Kafka's C client does by default. So a job's events stay in order, in one partition, whichever log you use.

Now a producer. `UNTIL` stops at a moment, so that you can live through the two weeks day by day in lesson 05. Create `usage/produce.py`:

<!-- file: usage/produce.py -->
~~~python
"""Put the events on the log, in the order in which they were sent.

usage: python -m usage.produce [UNTIL]      the whole log from the start, up to a moment
       python -m usage.produce FROM UNTIL   add what was sent in between
"""
import json
import sys

from usage.log import open_log


def main():
    start, until = ([""] + (sys.argv[1:] or ["9999"]))[-2:]
    log, records = open_log(), []
    with open("data/events.jsonl", "rb") as f:
        for line in f:
            event = json.loads(line)
            if start <= event["sent"] < until:
                records.append((str(event["job"]).encode(), line.rstrip()))
    if not start:
        log.recreate()
    log.append(records)
    print(f"{len(records)} records sent to {type(log).__name__}")


if __name__ == "__main__":
    main()
~~~

### Step 2. The collector

Create `usage/collect.py`:

<!-- file: usage/collect.py -->
~~~python
"""Copy new records from the log into files. Safe to kill at any point, and to run again.

  lake/raw/0/000000000000-000000004999.jsonl     partition 0, offsets 0 to 4999

usage: python -m usage.collect [RECORDS_PER_FILE]
"""
import os
import signal
import sys
from pathlib import Path

from usage.log import PARTITIONS, open_log

RAW = Path("lake/raw")


def here(point):
    """FAULT=point kills the process at that point, as if the power had gone."""
    if os.environ.get("FAULT") == point:
        os.kill(os.getpid(), signal.SIGKILL)


def files(folder):
    """The finished files of one partition: (first offset, last offset, path), checked for holes."""
    found = sorted((*map(int, path.stem.split("-")), path) for path in folder.glob("*.jsonl"))
    expected = 0
    for first, last, path in found:
        if first != expected:
            raise RuntimeError(f"{path}: expected offset {expected} here")
        expected = last + 1
    return found


def save(folder, first, records):
    """All records and their position in one step, or nothing."""
    folder.mkdir(parents=True, exist_ok=True)
    unfinished = folder / "unfinished.tmp"
    with open(unfinished, "wb") as f:
        half = len(records) // 2
        f.writelines(r + b"\n" for r in records[:half])
        f.flush()
        here("half")
        f.writelines(r + b"\n" for r in records[half:])
        f.flush()
        os.fsync(f.fileno())
    here("written")
    os.rename(unfinished, folder / f"{first:012}-{first + len(records) - 1:012}.jsonl")
    here("renamed")
    directory = os.open(folder, os.O_RDONLY)
    os.fsync(directory)  # the new name is in the directory, not in the file
    os.close(directory)


def collect(log, raw=RAW, size=5_000):
    """Everything that's on the log now. Returns the number of new records."""
    new = 0
    for partition in range(PARTITIONS):
        folder = raw / str(partition)
        done = files(folder)
        offset, end = (done[-1][1] + 1 if done else 0), log.end(partition)
        while offset < end:
            records = log.read(partition, offset, min(size, end - offset))
            if not records:
                raise RuntimeError(f"partition {partition}: nothing to read at {offset}, but it ends at {end}")
            save(folder, offset, records)
            offset += len(records)
            new += len(records)
    return new


if __name__ == "__main__":
    print(collect(open_log(), size=int(sys.argv[1]) if len(sys.argv) > 1 else 5_000), "new records")
~~~

Follow one batch through `save`. Until the rename, there's only `unfinished.tmp`, which nobody reads and the next run overwrites. After it, the records *and* the new position are there. There's no moment with one and not the other.

`collect` stops at the end that it saw when it started. So it's a job that ends, and something else has to start it again and again. That'll be Airflow.

### Step 3. Run it

Start the Kafka container from [Event streams, lesson 03](../../../shared-units/event-streams/lessons/03-relay-and-resend.md), step 4, if it isn't running (`docker start lab-kafka`). Then:

~~~bash
export USAGE_KAFKA=127.0.0.1:9092
uv run python -m usage.produce 2026-11-02
uv run python -m usage.collect 1000
uv run python -m usage.produce 2026-11-02 2026-11-03
uv run python -m usage.collect 1000
uv run python -m usage.collect 1000
find lake/raw -type f | sort | head -5
~~~

~~~text
$ export USAGE_KAFKA=127.0.0.1:9092
$ uv run python -m usage.produce 2026-11-02
6033 records sent to KafkaLog
$ uv run python -m usage.collect 1000
6033 new records
$ uv run python -m usage.produce 2026-11-02 2026-11-03
6032 records sent to KafkaLog
$ uv run python -m usage.collect 1000
6032 new records
$ uv run python -m usage.collect 1000
0 new records
$ find lake/raw -type f | sort | head -5
lake/raw/0/000000000000-000000000999.jsonl
lake/raw/0/000000001000-000000001956.jsonl
lake/raw/0/000000001957-000000002956.jsonl
lake/raw/0/000000002957-000000003956.jsonl
lake/raw/0/000000003957-000000004016.jsonl
~~~

<!-- run: uv run python -m usage.produce 2026-11-02 && uv run python -m usage.collect 1000 && uv run python -m usage.produce 2026-11-02 2026-11-03 && uv run python -m usage.collect 1000 && uv run python -m usage.collect 1000 | grep -qx '0 new records' -->

The third run found nothing to do. It knew that from the file names alone. If you don't want to run Kafka all the time, `unset USAGE_KAFKA`: everything works with the plain files in `data/log` too, and gives the same result.

The files are raw on purpose. Each line has the bytes that were sent, unparsed. If you find a bug in your cleaning next month, you can clean everything again. If you'd thrown away what you didn't understand, you couldn't.

### Step 4. Kill it everywhere

Create `tests/test_collect.py`:

<!-- file: tests/test_collect.py -->
~~~python
import os
import random
import subprocess
import sys

import pytest
from usage.collect import collect, files
from usage.log import PARTITIONS, FileLog


@pytest.fixture
def lab(tmp_path):
    """A folder with a log of 700 records, and a function that runs the collector in it."""
    log = FileLog(tmp_path / "data/log")
    log.recreate()
    log.append([(str(n % 97).encode(), f'{{"n": {n}}}'.encode()) for n in range(700)])

    def run(fault=""):
        env = os.environ | {"FAULT": fault, "PYTHONPATH": os.getcwd()}
        env.pop("USAGE_KAFKA", None)
        return subprocess.run([sys.executable, "-m", "usage.collect", "50"], cwd=tmp_path, env=env).returncode

    return tmp_path, log, run


def saved(folder, partition):
    return [line for _, _, path in files(folder / f"lake/raw/{partition}") for line in path.read_bytes().splitlines()]


@pytest.mark.parametrize("point", ["half", "written", "renamed"])
def test_a_kill_loses_nothing_and_doubles_nothing(lab, point):
    folder, log, run = lab
    for _ in range(4):
        assert run(point) == -9
    assert run() == 0
    for partition in range(PARTITIONS):
        assert saved(folder, partition) == log.lines(partition)


def test_a_growing_log(tmp_path):
    rng, log = random.Random(5), FileLog(tmp_path / "log")
    log.recreate()
    for step in range(20):
        log.append([(str(rng.random()).encode(), str(step).encode()) for _ in range(rng.randrange(40))])
        collect(log, tmp_path / "lake/raw", size=rng.randrange(1, 20))
    for partition in range(PARTITIONS):
        assert saved(tmp_path, partition) == log.lines(partition)


def test_a_missing_file_is_noticed(lab):
    folder, _, run = lab
    run()
    files(folder / "lake/raw/1")[1][2].unlink()
    assert run() == 1
~~~

<!-- run: uv run pytest -q -->

~~~bash
uv run pytest -q
~~~

~~~text
$ uv run pytest -q
.....                                                                                                  [100%]
5 passed in 1.54s
~~~

For each point, the test kills four runs in a row and then lets one finish. It doesn't check for "no error". It compares every line with the log.

## Break it

Now the version that most people write first: the position in a file of its own. Create `usage/collect_two_places.py`:

<!-- file: usage/collect_two_places.py -->
~~~python
"""A collector that keeps its position in a second file. Don't use this one."""
import os
import sys
from pathlib import Path

from usage.collect import here
from usage.log import open_log

order, size, log = sys.argv[1], 1_000, open_log()
raw = Path(f"tmp/{order}")
raw.mkdir(parents=True, exist_ok=True)
position = raw / "position"
offset = int(position.read_text()) if position.exists() else 0
while records := log.read(0, offset, size):
    def write():
        with open(raw / "events.jsonl", "ab") as f:
            f.writelines(r + b"\n" for r in records)

    def note():
        position.write_text(str(offset + len(records)))

    first, second = (write, note) if order == "write-first" else (note, write)
    first()
    if offset == 2_000 and not os.environ.get("AGAIN"):
        here("between")
    second()
    offset += len(records)
print(order, "log:", log.end(0), "saved:", len((raw / "events.jsonl").read_bytes().splitlines()))
~~~

~~~bash
for order in write-first note-first; do
  FAULT=between uv run python -m usage.collect_two_places $order
  AGAIN=1 uv run python -m usage.collect_two_places $order
done 2>&1 | grep log:
~~~

~~~text
$ for order in write-first note-first; do
  FAULT=between uv run python -m usage.collect_two_places $order
  AGAIN=1 uv run python -m usage.collect_two_places $order
done 2>&1 | grep log:
write-first log: 4017 saved: 5017
note-first log: 4017 saved: 3017
~~~

<!-- run: rm -rf tmp && for order in write-first note-first; do FAULT=between uv run python -m usage.collect_two_places $order; AGAIN=1 uv run python -m usage.collect_two_places $order; done > two-places.txt 2> /dev/null; awk '{ if ($3 == $5) exit 1 }' two-places.txt && rm -rf two-places.txt tmp -->

One kill, and a thousand events are there twice, or gone. Swapping the two lines only chooses which. Flushing more often doesn't help either: it makes the gap smaller, and you'll still fall into it one day.

Doubles are the lesser evil, because you can remove them later if every event has an id. Lost ones are gone. So if you ever *have* to keep the position somewhere else, write first.

## Check it

The tests pass, and the raw files hold exactly what's on the log:

<!-- run: rm -rf lake && uv run python -m usage.produce && uv run python -m usage.collect && cat lake/raw/*/*.jsonl | sort | sha256sum && sort data/events.jsonl | sha256sum -->

~~~bash
rm -rf lake
uv run python -m usage.produce
uv run python -m usage.collect
cat lake/raw/*/*.jsonl | sort | sha256sum
sort data/events.jsonl | sha256sum
~~~

~~~text
$ rm -rf lake
$ uv run python -m usage.produce
84600 records sent to KafkaLog
$ uv run python -m usage.collect
84600 new records
$ cat lake/raw/*/*.jsonl | sort | sha256sum
7567d82365815754a0cb03e84cad7067f26feff3004e9de721f907074f73f1be  -
$ sort data/events.jsonl | sha256sum
7567d82365815754a0cb03e84cad7067f26feff3004e9de721f907074f73f1be  -
~~~

**Explain it:** Why is the position in the file's name better than in a file next to it? What does a kill between the rename and the last `fsync` leave behind, and what changes if the *machine* loses power there? Why doesn't the collector commit offsets to Kafka? What would `auto.offset.reset` have done after a long holiday? Why does the raw folder keep the duplicates?

**Read.** `man 2 rename`, the first three paragraphs: what does it promise if the new name already exists? Then the section [Offsets and Consumer Position](https://kafka.apache.org/41/javadoc/org/apache/kafka/clients/consumer/KafkaConsumer.html) of Kafka's consumer documentation, and "Storing Offsets Outside Kafka" on the same page. Which systems does it name as examples?

Next: raw lines are for machines. Lesson 04 makes tables that people can use, and puts a price on them that changes halfway through the month.
