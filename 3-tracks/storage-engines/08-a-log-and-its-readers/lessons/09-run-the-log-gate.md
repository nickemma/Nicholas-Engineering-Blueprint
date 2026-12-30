# 09 Run the log gate

> Storage engines track: A log and its readers · Time: ~3 h · Builds on: 08

## The problem

You have thirty tests, and all of them pass. Now be somebody else: a program in another language, written by someone who hasn't read your lessons. It knows the protocol, and it makes a mistake. It packs one record, and writes three billion into the field for the count:

~~~bash
cd ~/switchyard-streams
stream/target/release/logd /tmp/stream-l9 127.0.0.1:7700 segment=100 compact=0 &
PYTHONPATH=$BLUEPRINT_ROOT/3-tracks/storage-engines/08-a-log-and-its-readers/gate python3 -B -c '
from wire import Client, batch
client = Client(7700)
for n in range(6):
    print(client.append(batch([(b"ada", b"%030d" % n)], count=3_000_000_000)))'
sleep 2; kill %1; wait
stream/target/release/logd /tmp/stream-l9 127.0.0.1:7700
~~~

~~~text
/tmp/stream-l9 up to offset 0, on 127.0.0.1:7700
0
3000000000
6000000000
9000000000
12000000000
15000000000
558 -> 375 bytes
Error: Custom { kind: InvalidData, error: "/tmp/stream-l9/0/00000000000000000000.log at byte 48: records are missing at its end" }
~~~

Six batches were taken, with offsets that are three billion apart. Then the cleaner ran, and after that the log **never opens again**. Not by restarting, and not by deleting the small files. Every record in it is lost, because of a client's typo.

Where is the bug? Try to find it before you read on. Each part does what its lesson says.

<details>
<summary>Answer</summary>

It's between lessons 02 and 04. In 02, `parse` lets a batch have fewer records than its count, because 04 would need that: after compaction it's normal. But nobody said that it's *not* normal in a batch that comes from a producer. In 04, `stretch` gives a batch the offsets of the empty ones after it, and writes the new count with `as u32`. Two of these batches together take six billion offsets, and `u32` ends at 4.3 billion. `as` cuts off the rest without a word. The segment now claims to end long before the next one begins.

</details>

Your tests can't see it, for a simple reason: they make their batches with `pack`, and `pack` counts correctly. Both sides of each test are your own.

## The mental model

~~~text
 your workspace ──▶ formatting, Clippy, 30 tests               does each part work?
                ──▶ a client in Python, and strace             does it work for somebody else?
                ──▶ four labs: slow, killed, asleep, crashed   does it work on a bad day?
                ──▶ 9 copies, one bug in each ──▶ must FAIL    would you notice if it didn't?
~~~

## The pattern

**Write the other side a second time.** [`wire.py`](../gate/wire.py) has the frames, the checksums, the batches and the protocol in 150 lines of Python, made from the pictures in the lessons. If your CRC were wrong, your reader and your writer would agree about it. This one wouldn't.

**A check that can't fail says nothing.** So the gate plants bugs, and requires each one to be found.

## Build it

### Step 1: Close the gap

The door is the right place, as always. After compaction a batch may have holes, but a new one can't:

<!-- edit: stream/src/log.rs -->
~~~rust
        let new = Batch::parse(batch).map_err(refused)?;
        if let Some(first) = self.producers.check(&new).map_err(refused)? {
~~~

Replace it with:

~~~rust
        let new = Batch::parse(batch).map_err(refused)?;
        // After compaction a batch can have fewer records than offsets, but not before.
        let records = new.records().count();
        if records != new.count as usize {
            let why = format!("a batch of {records} records that says {}", new.count);
            return Err(refused(why));
        }
        if let Some(first) = self.producers.check(&new).map_err(refused)? {
~~~

And if a count ever doesn't fit again, for whatever reason, then stop before it's written, instead of writing something else:

<!-- edit: stream/src/batch.rs -->
~~~rust
    let first = u64::from_le_bytes(batch[..8].try_into().unwrap());
    batch[32..36].copy_from_slice(&((next - first) as u32).to_le_bytes());
}
~~~

Replace it with:

~~~rust
    let first = u64::from_le_bytes(batch[..8].try_into().unwrap());
    let count = u32::try_from(next - first).expect("a segment has fewer records");
    batch[32..36].copy_from_slice(&count.to_le_bytes());
}
~~~

A test for it, next to the other bad batches:

<!-- edit: stream/tests/log.rs -->
~~~rust
    };
    for mut bad in [cut, pack(0, 0, &[]), pack(0, 0, &[record])] {
        let error = log.append(&mut bad, 1).unwrap_err();
~~~

Replace it with:

~~~rust
    };
    // Well-formed, but it claims three billion offsets for its two records.
    let mut greedy = batch(10, 2);
    greedy[32..36].copy_from_slice(&3_000_000_000u32.to_le_bytes());
    for mut bad in [cut, pack(0, 0, &[]), pack(0, 0, &[record]), greedy] {
        let error = log.append(&mut bad, 1).unwrap_err();
~~~

~~~bash
rm -r /tmp/stream-l9
cargo test --manifest-path stream/Cargo.toml --test log
~~~

<!-- run: cargo test --manifest-path stream/Cargo.toml --test log -->

Look for more places like this one: search for ` as u32` in your code. For each, ask who chose the number. In `protocol.rs`, why is `u32::try_from` used instead?

### Step 2: Run the gate

~~~bash
bash "$BLUEPRINT_ROOT/3-tracks/storage-engines/08-a-log-and-its-readers/gate/run.sh" "$PWD"
~~~

<!-- run: bash "$BLUEPRINT_ROOT/3-tracks/storage-engines/08-a-log-and-its-readers/gate/run.sh" "$PWD" -->

It takes less than a minute, and longer the first time, because every planted bug gets its own build:

~~~text
== stream (Rust)
test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 1.00s
test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 2.76s
test result: ok. 8 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 1.64s
test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 3.14s
test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 2.83s
test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 1.00s
test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.30s
test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.33s
== from outside, with a client in Python
  513 records in 7 files, and the answers are the files, byte for byte
  400 bad messages: 145 refused, 255 times hung up, and the log is as it was
  30 batches sent twice or more, through 2 restarts, and 30 are there
  24329 bytes became 3533, all 598 offsets are covered, and the table is the same
  47 new segments, and each time the old one was synced before
  4 syncs worked, and 4 batches were promised
== the labs
  sent 20, killed 6 times, found 20, 0 of them twice
  killed 40 times, 140 totals, 0 of them twice
== negative controls
negative control: served before the sync -> served before the sync
negative control: answered before the sync -> batches were promised, and
negative control: cleaned from the end -> after a crash at
negative control: sealed without a sync -> was created before the one before it was synced
negative control: producers forgotten -> producer 1
negative control: old epochs accepted -> old.epoch, 0).is_err()
negative control: a watermark that goes back -> a revision is missing
negative control: a count that lies -> took one record that said it was
negative control: pending output not saved -> revision of
log gate: pass
~~~

The checks from outside, one by one:

| Line | What it did |
|---|---|
| The answers are the files | Read your segment files with its own decoder, and compared them with what `sendfile` sent |
| 400 bad messages | Changed bytes in good frames, and put nonsense into frames that are good. No answer was wrong, and nothing got into the log |
| Sent twice or more | Used one name and its numbers through two restarts |
| Bytes became fewer | Kept its own table of all keys, and compared it with the compacted files |
| New segments | Watched your system calls. This is the bug from lesson 01 that no test can see |
| Syncs worked | Let the disk fail from the fifth sync on, as in lesson 02 |

### Step 3: Read the planted bugs

Each one is a bug that you've had in your hands:

| Control | From | What finds it |
|---|---|---|
| Sealed without a sync | 01 | The trace |
| Answered before the sync | 02 | The failing disk |
| Served before the sync | 03 | A test |
| Cleaned from the end | 04 | The crash between two files |
| Producers forgotten | 05 | The model with restarts |
| Old epochs accepted | 06 | The model with members that die |
| A watermark that goes back | 07 | The revisions |
| Pending output not saved | 08 | The crash at any moment |
| A count that lies | 09 | The client in Python |

Three of the nine are found only from outside.

## Break it

The gate itself was broken twice before it worked, and both times the planted bugs showed it. Here's the first.

The check for new segments used *one* client, which sent a batch, waited for its answer, and sent the next. The good code passed. Then the copy without the sync passed as well. Think about why, with what you know from lesson 02.

<details>
<summary>Answer</summary>

With one client that waits, every batch is synced before the next one comes. When a new segment starts, there's nothing in the old one that isn't on disk already, and the missing sync does no harm. It takes a *group*: one batch fills the segment, and the next one in the same group starts a new one, before their sync. Now the check has sixteen clients.

So the bug from lesson 01 can only do damage because of the feature from lesson 02. Neither lesson alone would have told you.

</details>

The second one: with sixteen clients, the check sometimes failed on the *good* code. When two threads make calls at the same time, `strace` cuts lines in two, `fdatasync(4 <unfinished ...>` and `<... fdatasync resumed>`, and the script didn't put them together. If you'd run it once, you'd have seen green, or gone looking for a bug that isn't there. Run a new check many times, on good code and on broken code, before you trust it.

Now you. Take a bug that isn't in the table, one that you've made yourself while working on this module. Plant it in a copy, and run the gate on it. Does it notice? If not, you've found the next gap.

## What it can't do yet

This module ends here. What you have is a log on **one machine**, and if that machine is gone, so is the log. In the capstone, three brokers keep copies of each partition. Your Raft group decides who leads, and you find out how much of what you've built depended on there being only one.

Also open, and on purpose: no login and no encryption, one batch at a time for each producer, no compression, and small files that nobody merges.

## Check it

- The last line is `log gate: pass`.
- You can say for each planted bug what a user would see, and when.
- You've planted one of your own.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `expected the lesson's code in …` | Your code differs from the lesson's at the place where a bug is planted. That's fine if you know why. Compare that place |
| `Address already in use` in a lab | The labs use ports from 7801 to 7832. Something else has one of them |
| `a worker that slept moved the group back` | The epoch isn't checked, or your machine was so busy that the *other* worker's session ended too. Run it again, alone |
| `the '…' control failed without: …` | It failed, but for another reason, often because it doesn't compile. The output is above that line |

Back to the [module](../README.md), or on to its [exercises](../exercises.md).

Read more: the [Jepsen reports](https://jepsen.io/analyses), where somebody who wasn't there when it was built looks at one system after another, and [Kafka's protocol guide](https://kafka.apache.org/41/design/protocol/), written for people who write the other side.
