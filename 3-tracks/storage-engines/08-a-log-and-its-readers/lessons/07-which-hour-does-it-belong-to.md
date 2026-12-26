# 07 Which hour does it belong to?

> Storage engines track: A log and its readers · Time: ~7 h · Builds on: 06

## The problem

Machines report what they use: "10 GPU seconds for Ben". You add it up for each hour, and send Ben a bill.

At 9:50, one of the machines loses its connection. It goes on working and writes its reports down. At 10:30 it's back, and sends forty minutes' worth of them in one go. Which hour do they belong to?

If you go by the time when they *arrive*, the bill for nine o'clock is too low and the one for ten is too high. If you ask for the same hour again tomorrow, by reading the log from the start, you'll even get a third answer, because then everything arrives within a second. The reports have to count for the time when it *happened*.

But then you have a new question. At 10:00, is the hour from nine to ten complete? How would you know that something is still missing?

## The mental model

~~~text
 machine 0   9:58 ─ 9:59 ─ 10:01 ─ 10:02      newest: 10:02
 machine 1   9:59 ─ 9:58 ─ 10:02              newest: 10:02
 machine 3   9:49                             newest:  9:49   ◀── the slowest one decides
                                              watermark = 9:49 − 1 min

 9:00 ─────────────── 10:00 ─────────────── 11:00
 [ window: open until the watermark is here ▲ ]
~~~

| Term | Meaning here |
|---|---|
| **Event time** | When it happened, by the clock of whoever reports it |
| **Processing time** | When you got to see it |
| **Window** | A piece of event time with a total, here an hour |
| **Watermark** | "I believe that everything before this has arrived". It moves as events arrive, not as the clock ticks |
| **Disorder** | How much out of order the events of *one* source can be |
| **Late** | After the watermark. The belief was wrong |
| **Revision** | A total can be told more than once. The highest revision counts |

## The pattern

**Say what you know, and correct it when you know better.** You can't be sure that an hour is complete, unless you wait forever. So there are three things that you'd like to have, and you only get to choose two: an early answer, an answer that's final, and one that's right.

For a bill, being right is a must. So the first total comes early, and if something comes late, there's a corrected one. And what comes *too* late even for that is counted. It must never just disappear.

## Build it

### Step 1: The library

It has no thread, no clock and no file. Time comes in as an argument, as for the groups in lesson 06, and lesson 08 will need to save all of it.

<!-- file: stream/src/windows.rs -->
~~~rust
//! Adds up amounts for each key and hour, by the time when things happened, and not by the
//! time when we heard of them.

use std::collections::BTreeMap;

/// All in milliseconds.
#[derive(Clone, Copy, Debug)]
pub struct Rules {
    /// How long a window is, like an hour.
    pub size: u64,
    /// How far out of order the events of one source can be.
    pub disorder: u64,
    /// How long after its end a window still takes late events, and corrects its total.
    pub lateness: u64,
    /// We don't wait for a source that has been quiet for so long.
    pub idle: u64,
}

#[derive(Clone, Copy, Debug)]
pub struct Event<'a> {
    pub key: &'a [u8],
    /// Who reports it.
    pub source: u64,
    /// When it happened, by the clock of the source.
    pub time: u64,
    pub amount: u64,
}

/// What a key has used in a window. A higher revision replaces a lower one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Total {
    pub key: Vec<u8>,
    pub start: u64,
    pub amount: u64,
    pub revision: u64,
}

#[derive(Default)]
struct Window {
    amount: u64,
    /// The revision of the next total.
    revision: u64,
    /// Is there something that no total has told yet?
    changed: bool,
}

struct Source {
    /// The time of its newest event.
    newest: u64,
    /// When we heard from it, by our own clock.
    heard: u64,
}

pub struct Windows {
    rules: Rules,
    sources: BTreeMap<u64, Source>,
    /// By start and key, so that the ones that end first come first.
    windows: BTreeMap<(u64, Vec<u8>), Window>,
    /// We believe that everything before this time has arrived. Never goes back.
    watermark: u64,
    /// Events that came after their window was forgotten, and what they add up to.
    pub too_late: (u64, u64),
}

impl Windows {
    pub fn new(rules: Rules) -> Self {
        Self {
            rules,
            sources: BTreeMap::new(),
            windows: BTreeMap::new(),
            watermark: 0,
            too_late: (0, 0),
        }
    }

    /// `now` is our own time.
    pub fn add(&mut self, event: Event, now: u64) {
        let source = self.sources.entry(event.source).or_insert(Source {
            newest: event.time,
            heard: now,
        });
        source.newest = source.newest.max(event.time);
        source.heard = now;

        let start = event.time - event.time % self.rules.size;
        if self.is_over(start, self.rules.lateness) {
            self.too_late.0 += 1;
            self.too_late.1 += event.amount;
            return;
        }
        let window = self.windows.entry((start, event.key.to_vec())).or_default();
        window.amount += event.amount;
        window.changed = true;
    }

    /// Totals of all windows that are over, and corrections for those that were before.
    pub fn advance(&mut self, now: u64) -> Vec<Total> {
        // A chain is as slow as its slowest link. But a dead link must not stop it forever.
        let alive = |source: &&Source| now.saturating_sub(source.heard) <= self.rules.idle;
        let newest = self.sources.values().filter(alive).map(|s| s.newest);
        if let Some(slowest) = newest.min() {
            let watermark = slowest.saturating_sub(self.rules.disorder);
            self.watermark = self.watermark.max(watermark);
        }

        let mut totals = Vec::new();
        for ((start, key), window) in &mut self.windows {
            if start + self.rules.size > self.watermark {
                break;
            }
            if window.changed {
                totals.push(Total {
                    key: key.clone(),
                    start: *start,
                    amount: window.amount,
                    revision: window.revision,
                });
                window.revision += 1;
                window.changed = false;
            }
        }
        while let Some(first) = self.windows.first_entry() {
            let end = first.key().0 + self.rules.size;
            if end + self.rules.lateness > self.watermark {
                break;
            }
            first.remove();
        }
        totals
    }

    pub fn watermark(&self) -> u64 {
        self.watermark
    }

    /// How many windows it has in memory.
    pub fn open(&self) -> usize {
        self.windows.len()
    }

    fn is_over(&self, start: u64, lateness: u64) -> bool {
        start + self.rules.size + lateness <= self.watermark
    }
}
~~~

<!-- edit: stream/src/lib.rs -->
~~~rust
pub mod server;
pub mod writer;
~~~

Replace it with:

~~~rust
pub mod server;
pub mod windows;
pub mod writer;
~~~

Look at `advance`, which has all the decisions:

- **The slowest source decides.** If machine 0 is at 10:02 and machine 3 at 9:49, there may still be something for the hour before ten.
- **Unless it's been quiet for too long.** A machine that was switched off for good would otherwise stop all the bills for all customers. That's the only place where *our* clock matters, and it's a guess, like the session in lesson 06.
- **It never goes back.** You'll see below what happens if it does.
- **Totals are told when something has changed**, not for each event. If 240 late events arrive together, that's one correction.
- **A window is forgotten** when the watermark is `lateness` past its end. Otherwise the memory would grow forever. From then on, events for it are too late.

And why do *sources* have a place in the watermark, and not partitions? The key decides the partition, so all of Ben's events are in one of them. In there, reports from many machines are mixed. Each machine sends its own in order, more or less, so it's the machine that can be ahead or behind.

### Step 2: Compare it with the truth

For someone who has all the events and no hurry, this is easy: put them into a map. That's the model:

<!-- file: stream/tests/windows.rs -->
~~~rust
use std::collections::BTreeMap;

use stream::windows::{Event, Rules, Total, Windows};

const MINUTE: u64 = 60_000;
const HOUR: u64 = 60 * MINUTE;
const RULES: Rules = Rules {
    size: HOUR,
    disorder: 5 * MINUTE,
    lateness: HOUR,
    idle: 10 * MINUTE,
};

struct Random(u64);

impl Random {
    fn below(&mut self, limit: u64) -> u64 {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1);
        (self.0 >> 33) % limit
    }
}

const KEYS: [&[u8]; 3] = [b"ada", b"ben", b"cat"];

/// Events of four sources over ten hours, with the time when each one arrives, in that
/// order. An event is up to `delay` on its way.
fn events(seed: u64, delay: u64) -> Vec<(u64, Event<'static>)> {
    let mut random = Random(seed);
    let mut events: Vec<_> = (0..2000)
        .map(|_| {
            let time = random.below(10 * HOUR);
            let event = Event {
                key: KEYS[random.below(3) as usize],
                source: random.below(4),
                time,
                amount: random.below(100) + 1,
            };
            (time + random.below(delay + 1), event)
        })
        .collect();
    // At the end, every source says something much later, so that all windows get closed.
    events.extend((0..4).map(|source| {
        let time = 100 * HOUR;
        let event = Event {
            key: b"end",
            source,
            time,
            amount: 0,
        };
        (time, event)
    }));
    events.sort_by_key(|(arrival, _)| *arrival);
    events
}

type Bill = BTreeMap<(u64, Vec<u8>), u64>;

/// Runs all events through, and returns the last revision of each total. Counts corrections.
fn run(rules: Rules, events: &[(u64, Event)]) -> (Bill, u64, Windows) {
    let (mut windows, mut bill, mut corrections) = (Windows::new(rules), Bill::new(), 0);
    let mut revisions = BTreeMap::new();
    for &(arrival, event) in events {
        windows.add(event, arrival);
        for Total {
            key,
            start,
            amount,
            revision,
        } in windows.advance(arrival)
        {
            let next = revisions.entry((start, key.clone())).or_insert(0);
            assert_eq!(revision, *next, "a revision is missing or came twice");
            *next += 1;
            corrections += u64::from(revision > 0);
            bill.insert((start, key), amount);
        }
    }
    (bill, corrections, windows)
}

/// The simple way, for somebody who has all the events and all the time in the world.
fn truth(events: &[(u64, Event)]) -> Bill {
    let mut bill = Bill::new();
    for (_, event) in events.iter().filter(|(_, e)| e.amount > 0) {
        let start = event.time / HOUR * HOUR;
        *bill.entry((start, event.key.to_vec())).or_default() += event.amount;
    }
    bill
}

#[test]
fn if_nobody_is_later_than_agreed_the_first_total_is_right() {
    for seed in 0..50 {
        let events = events(seed, RULES.disorder);
        let (bill, corrections, windows) = run(RULES, &events);
        assert_eq!(bill, truth(&events), "seed {seed}");
        assert_eq!((corrections, windows.too_late), (0, (0, 0)), "seed {seed}");
    }
}

#[test]
fn nothing_gets_lost_without_a_word() {
    let (mut corrected, mut refused) = (0, 0);
    for seed in 0..50 {
        let events = events(seed, 3 * HOUR);
        let (bill, corrections, windows) = run(RULES, &events);
        let (count, amount) = windows.too_late;
        let (found, expected): (u64, u64) = (bill.values().sum(), truth(&events).values().sum());
        assert_eq!(found + amount, expected, "seed {seed}");
        (corrected, refused) = (corrected + corrections, refused + count);
    }
    // The events were late enough to try both.
    assert!(corrected > 100 && refused > 100, "{corrected}, {refused}");
}

#[test]
fn a_quiet_source_holds_everybody_up_but_not_forever() {
    let mut windows = Windows::new(RULES);
    let event = |source, time| Event {
        key: b"ada",
        source,
        time,
        amount: 1,
    };
    windows.add(event(1, 0), 0);
    windows.add(event(2, 0), 0);
    windows.add(event(1, 2 * HOUR), 9 * MINUTE);
    assert!(
        windows.advance(10 * MINUTE).is_empty(),
        "source 2 may still have something"
    );
    let totals = windows.advance(11 * MINUTE);
    assert_eq!(totals.len(), 1);
    assert_eq!((totals[0].amount, totals[0].revision), (2, 0));

    // Source 2 was only cut off, and now it sends what it had.
    windows.add(event(2, 59 * MINUTE), 12 * MINUTE);
    let totals = windows.advance(12 * MINUTE);
    assert_eq!((totals[0].amount, totals[0].revision), (3, 1));
}

#[test]
fn it_forgets_what_it_has_closed() {
    let events = events(1, RULES.disorder);
    let (_, _, windows) = run(RULES, &events);
    assert_eq!(windows.open(), 1); // the window of the last events
}
~~~

~~~bash
cargo test --manifest-path stream/Cargo.toml --test windows
~~~

<!-- run: cargo test --manifest-path stream/Cargo.toml --test windows -->

~~~text
test a_quiet_source_holds_everybody_up_but_not_forever ... ok
test it_forgets_what_it_has_closed ... ok
test if_nobody_is_later_than_agreed_the_first_total_is_right ... ok
test nothing_gets_lost_without_a_word ... ok
test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.41s
~~~

The first two tests are two different promises:

- If all events keep to the agreed disorder, the *first* total of every window is right, and there are no corrections.
- If they don't, nothing is promised about the first total. But the last totals plus the events that were too late are exactly everything. That's the one you need for a bill: it may be wrong for a while, but you always know by how much.

The last assertion there makes sure that the random events were late enough for both to happen. You know why from lesson 04.

### Step 3: Cut a machine off

Here's the story from the beginning, as a program. Four machines report 10 seconds of use every 10 seconds, two of them for Ben. He uses 7,200 seconds an hour. Machine 3 is cut off from 9:50 to 10:30:

<!-- file: stream/examples/hours.rs -->
~~~rust
//! Four machines report what two tenants use. One of them loses its connection for a while.
//! What ends up on the bill, and when?

use std::collections::BTreeMap;

use stream::windows::{Event, Rules, Windows};

const MINUTE: u64 = 60_000;
const HOUR: u64 = 60 * MINUTE;

/// Each machine reports 10 seconds of use every 10 seconds, for one of the tenants, from
/// 9:00 to 13:00. Machine 3 is cut off from 9:50 to 10:30, and then sends all it has.
fn events() -> Vec<(u64, Event<'static>)> {
    let mut events = Vec::new();
    for time in (9 * HOUR..13 * HOUR).step_by(10_000) {
        for source in 0..4 {
            let cut_off = source == 3 && (590 * MINUTE..630 * MINUTE).contains(&time);
            // The others need up to 20 seconds, and overtake each other.
            let delay = (time / 10_000 * 7 + source * 3) % 21 * 1000;
            let arrival = if cut_off { 630 * MINUTE } else { time + delay };
            let key: &[u8] = if source % 2 == 0 { b"ada" } else { b"ben" };
            events.push((
                arrival,
                Event {
                    key,
                    source,
                    time,
                    amount: 10,
                },
            ));
        }
    }
    events.sort_by_key(|(arrival, _)| *arrival);
    events
}

fn main() {
    let events = events();
    let (mut happened, mut arrived) = (BTreeMap::new(), BTreeMap::new());
    for (arrival, event) in events.iter().filter(|(_, event)| event.key == b"ben") {
        *happened.entry(event.time / HOUR).or_insert(0) += event.amount;
        *arrived.entry(arrival / HOUR).or_insert(0) += event.amount;
    }
    println!("Ben's seconds     9:00  10:00  11:00  12:00");
    for (name, bill) in [("he used", &happened), ("by arrival", &arrived)] {
        let line: Vec<_> = (9..13).map(|hour| format!("{:>5}", bill[&hour])).collect();
        println!("{name:<16} {}", line.join("  "));
    }

    println!("\ndisorder  lateness  idle    9:00 told at     corrected   too late");
    for (disorder, lateness, idle) in [(0, 0, 5), (1, 0, 5), (1, 60, 5), (1, 0, 60), (45, 0, 60)] {
        let rules = Rules {
            size: HOUR,
            disorder: disorder * MINUTE,
            lateness: lateness * MINUTE,
            idle: idle * MINUTE,
        };
        let mut windows = Windows::new(rules);
        let mut told = Vec::new();
        for &(arrival, event) in &events {
            windows.add(event, arrival);
            let totals = windows.advance(arrival).into_iter();
            let bens = totals.filter(|total| total.key == b"ben" && total.start == 9 * HOUR);
            told.extend(bens.map(|total| (arrival, total.amount)));
        }
        let text = |&(at, amount): &(u64, u64)| {
            let minutes = at / MINUTE;
            format!("{amount} at {}:{:02}", minutes / 60, minutes % 60)
        };
        println!(
            "{disorder:>4} min  {lateness:>4} min  {idle:>2} min  {:<16} {:<11} {:>4} s",
            text(&told[0]),
            told[1..].last().map_or("-".into(), text),
            windows.too_late.1,
        );
    }
}
~~~

Before you run it: with `disorder` 1 minute, `lateness` 0 and `idle` 5 minutes, when is the total for nine o'clock told, and is it right?

~~~bash
cargo run --quiet --release --example hours --manifest-path stream/Cargo.toml
~~~

<!-- run: cargo fmt --manifest-path stream/Cargo.toml --check && cargo clippy --quiet --manifest-path stream/Cargo.toml --all-targets -- -D warnings && cargo run --quiet --release --example hours --manifest-path stream/Cargo.toml -->

~~~text
Ben's seconds     9:00  10:00  11:00  12:00
he used           7200   7200   7200   7200
by arrival        6590   7800   7200   7200

disorder  lateness  idle    9:00 told at     corrected   too late
   0 min     0 min   5 min  6590 at 10:00    -            640 s
   1 min     0 min   5 min  6600 at 10:01    -            600 s
   1 min    60 min   5 min  6600 at 10:01    7200 at 10:30    0 s
   1 min     0 min  60 min  7200 at 10:30    -              0 s
  45 min     0 min  60 min  7200 at 10:45    -              0 s
~~~

The upper part is the reason for this lesson. By arrival, 610 seconds are missing from the first hour, and the second has 600 too many. (The other ten were on their way at ten o'clock, though nobody was cut off.)

The lower part is five ways to deal with it:

| Row | What it does | What it costs |
|---|---|---|
| 1 | Waits for nothing | Even without any trouble it loses 40 seconds: events that overtook each other |
| 2 | Gives the others a minute. After 5 it stops waiting for machine 3 | 600 seconds never get on a bill |
| 3 | The same, and remembers the window for an hour more | The bill comes at 10:01 and changes at 10:30 |
| 4 | Waits an hour for a quiet machine | The first bill is right, but *everybody's* comes at 10:30 |
| 5 | Allows for 45 minutes of disorder | Right as well, but it comes at 10:45 on every ordinary day too |

No row is best. Row 3 suits a bill that's sent at the end of the month. Row 2 would do for a graph on a dashboard, where nobody wants to see yesterday's numbers change.

## Break it

**Let the fastest one decide.** In `advance`, change `newest.min()` to `newest.max()`:

~~~text
test a_quiet_source_holds_everybody_up_but_not_forever ... FAILED
test it_forgets_what_it_has_closed ... ok
test if_nobody_is_later_than_agreed_the_first_total_is_right ... ok
test nothing_gets_lost_without_a_word ... ok
thread 'a_quiet_source_holds_everybody_up_but_not_forever' (2877887) panicked at tests/windows.rs:131:5:
test result: FAILED. 3 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.32s
~~~

Only one test notices, and in `hours` only row 4 gets much worse. It says `6600 at 10:01` now, just like row 2: waiting for a quiet machine is pointless if nobody listens to it. When all sources run at the same speed, `min` and `max` are nearly the same. This bug sleeps until the day when one falls behind.

**Let the watermark go back.** Put `min` back, and change the next lines to `self.watermark = watermark;`:

~~~text
Ben's seconds     9:00  10:00  11:00  12:00
he used           7200   7200   7200   7200
by arrival        6590   7800   7200   7200

disorder  lateness  idle    9:00 told at     corrected   too late
   0 min     0 min   5 min  6590 at 10:00    590 at 10:30   50 s
   1 min     0 min   5 min  6600 at 10:01    590 at 10:30   10 s
   1 min    60 min   5 min  6600 at 10:01    7200 at 10:30    0 s
   1 min     0 min  60 min  7200 at 10:30    -              0 s
  45 min     0 min  60 min  7200 at 10:45    -              0 s
~~~

Look at the first two rows. At 10:01, Ben's total was 6600 seconds, too low by the 600 that are missing. At 10:30 it was "corrected" to **590**. Machine 3 came back, and with it the watermark fell to 9:50. The window for nine o'clock had been closed and forgotten. Now it was open again, and empty. The late events went into it, and the new total replaced the old one.

A bill that's a bit low is annoying. One that's wrong by a factor of ten, because of a correction, is a disaster. "I've closed this" has to be final, so the watermark only moves forward.

Put the line back.

## What it can't do yet

- **It forgets everything when the process ends.** Lesson 08 saves it.
- **The last window stays open.** The watermark moves with events. If all machines stop, no event says that it's later now. Real systems let each source send a sign of life with its time, even if it has nothing to report.
- **It believes every clock.** One machine whose clock is a day ahead can't close the windows alone, because the slowest one decides. But one that's a day *behind* holds everyone up. And a single event from the year 2100 makes its source useless, since its newest time never goes back.
- **Hours, and nothing else.** Windows that overlap, or that end when a user is quiet, need more than one line for `start`.

## Check it

- Twenty-eight tests pass.
- You can say, for a dashboard, a bill and an alarm, how you'd choose `disorder`, `lateness` and `idle`, and what you give up.
- Without running it: what would row 3 say if machine 3 were back at 11:30?

<details>
<summary>Answer</summary>

The window for nine o'clock is forgotten when the watermark reaches 11:00, one hour after its end. At 11:30 that has happened. So Ben's first bill, 6600 seconds, stays as it is, and the events from before ten count as too late. Those from ten o'clock on still arrive in time, because their window closes an hour later.

</details>

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| No totals at all | One source has never been far enough, and `idle` is long. Print `watermark()` |
| `a revision is missing or came twice` | A window was forgotten and made again. Does the watermark go back? |
| Every total has revisions, even if nothing is late | `changed` isn't reset, or the disorder is set too low for these sources |
| The first test fails for some seeds only | `is_over` and `advance` don't agree about whether an end that *equals* the watermark is over |

Next: [State that survives](08-state-that-survives.md).

Read more: Tyler Akidau's [Streaming 101](https://www.oreilly.com/radar/the-world-beyond-batch-streaming-101/) and [102](https://www.oreilly.com/radar/the-world-beyond-batch-streaming-102/), which made these words common, and the [paper](https://www.vldb.org/pvldb/vol8/p1792-Akidau.pdf) behind them.
