# 02 Hold seats with a time limit

> Storage engines track: Reservations and inventory · Time: ~6 h · Builds on: 01

## The problem

Nobody pays for a ticket the instant they pick it. They type in passenger names, find a card, wait for the bank's check. If the seat isn't set aside during those minutes, two people can reach the payment page for the last seat, and one of them is charged for nothing. So the inventory **holds** the seat: it counts against the limits as if sold, but it isn't paid for yet.

A hold can't last forever, or abandoned checkouts would quietly empty the plane. So each hold gets a **time to live (TTL)**, and when it runs out, the seats go back on sale.

That raises a question this module has to get right before anything else: *whose clock decides* that a hold has expired? In the capstone, three replicas apply the same commands through Raft. If each one asks its own clock, a replica that falls a few hundred milliseconds behind expires a hold that the others ticketed. Now the replicas disagree about who has a seat, and Raft can't fix that, because Raft only promises they apply the same commands in the same order. It says nothing about the commands reading different clocks.

This lesson makes time an input. Every command carries the time it was proposed, holds expire only when an applied command says so, and two replicas that apply the same log end with identical state, even when one of them stalls halfway through.

## The mental model

~~~text
            hold(leg, class, seats, ttl)  ─────────▶  Active  (counts as used in every nest)
                                                       │
              confirm before the deadline ────────────┼──▶  Ticketed   seats move held → sold
              release                     ────────────┼──▶  Released   seats go back on sale
              any entry at or after the deadline ─────┴──▶  Expired    seats go back on sale
~~~

A replica's whole job is: `state = apply(state, now, command)`, one log entry at a time.

| Term | Meaning here |
|---|---|
| **Entry** | One command plus the time `now` the leader stamped on it when it proposed it |
| **Clock** | The latest `now` this state has applied. It only moves forward |
| **Deadline** | `clock + ttl` when the hold was made. The hold is dead **at** its deadline, not after it |
| **Expire** | Before every command, every active hold whose deadline has passed ends, all in one step |
| **Digest** | One number computed from the whole state, so two replicas can be compared at a glance |

One equation must hold on every leg after every entry: **sold + held + available(Y) = booking limit**. A seat is always in exactly one of those three places.

## The pattern

**Deterministic apply: a state machine may depend only on its state and the entry it's applying.** No clock reads, no random numbers, no iteration over a hash map whose order changes between runs. Whatever varies between machines, time included, goes *into* the entry, chosen once by the leader, and every replica reads the same value. Expiry then happens at the same point in the log everywhere.

Two smaller rules come with it. The clock takes the maximum of its current value and the entry's `now`, because a new leader's clock may be slightly behind the old one's, and time going backwards would un-expire holds. And retries get the same answer: confirming an already-ticketed hold says "ticketed" again and changes nothing.

## Build it

### Step 1: Count holds in the nests

A hold uses room exactly like a sale, so the leg needs a second counter beside `sold`. Make these changes to `inventory/src/leg.rs`. Each block shows the text to find, then what to replace it with.

<!-- edit: inventory/src/leg.rs -->
~~~rust
    sold: Vec<u32>,
}
~~~

Replace it with:

~~~rust
    sold: Vec<u32>,
    /// Seats promised to a hold that hasn't been paid for yet.
    held: Vec<u32>,
}
~~~

<!-- edit: inventory/src/leg.rs -->
~~~rust
            sold: vec![0; CLASSES.len()],
        })
~~~

Replace it with:

~~~rust
            sold: vec![0; CLASSES.len()],
            held: vec![0; CLASSES.len()],
        })
~~~

<!-- edit: inventory/src/leg.rs -->
~~~rust

    /// Everything sold in nest j: class j and every cheaper class.
    fn used(&self, j: usize) -> u32 {
        self.sold[j..].iter().sum()
    }
~~~

Replace it with:

~~~rust

    pub fn held_total(&self) -> u32 {
        self.held.iter().sum()
    }

    /// Everything sold or held in nest j: class j and every cheaper class.
    fn used(&self, j: usize) -> u32 {
        self.sold[j..].iter().sum::<u32>() + self.held[j..].iter().sum::<u32>()
    }
~~~

<!-- edit: inventory/src/leg.rs -->
~~~rust

    pub fn sell(&mut self, class: char, n: u32) -> Result<(), Refused> {
        let k = class_index(class)?;
~~~

Replace it with:

~~~rust

    fn room(&self, class: char, n: u32) -> Result<usize, Refused> {
        let k = class_index(class)?;
~~~

<!-- edit: inventory/src/leg.rs -->
~~~rust
        }
        self.sold[k] += n;
        Ok(())
    }
~~~

Replace it with:

~~~rust
        }
        Ok(k)
    }

    pub fn sell(&mut self, class: char, n: u32) -> Result<(), Refused> {
        let k = self.room(class, n)?;
        self.sold[k] += n;
        Ok(())
    }

    pub fn hold(&mut self, class: char, n: u32) -> Result<(), Refused> {
        let k = self.room(class, n)?;
        self.held[k] += n;
        Ok(())
    }

    /// The hold was paid for: its seats move from held to sold.
    pub(crate) fn ticket(&mut self, k: usize, n: u32) {
        self.held[k] -= n;
        self.sold[k] += n;
    }

    /// The hold ended without payment: its seats go back on sale.
    pub(crate) fn release(&mut self, k: usize, n: u32) {
        self.held[k] -= n;
    }

    /// A ticket was refunded.
    pub(crate) fn refund(&mut self, k: usize, n: u32) {
        self.sold[k] -= n;
    }
~~~

<!-- edit: inventory/src/leg.rs -->
~~~rust
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        writeln!(f, "class  limit  sold  nest-used  available")?;
        for (j, class) in CLASSES.iter().enumerate() {
            writeln!(
                f,
                "  {class}    {:>4}  {:>4}  {:>9}  {:>9}",
                self.limits[j],
                self.sold[j],
                self.used(j),
~~~

Replace it with:

~~~rust
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        writeln!(f, "class  limit  sold  held  nest-used  available")?;
        for (j, class) in CLASSES.iter().enumerate() {
            writeln!(
                f,
                "  {class}    {:>4}  {:>4}  {:>4}  {:>9}  {:>9}",
                self.limits[j],
                self.sold[j],
                self.held[j],
                self.used(j),
~~~

<!-- edit: inventory/src/leg.rs -->
~~~rust
            f,
            "seats {}, booking limit {}, sold {}",
            self.seats,
            self.booking_limit(),
            self.sold_total()
        )
~~~

Replace it with:

~~~rust
            f,
            "seats {}, booking limit {}, sold {}, held {}",
            self.seats,
            self.booking_limit(),
            self.sold_total(),
            self.held_total()
        )
~~~

What changed:

- `held` is a second per-class counter, and `used(j)` now adds sold **and** held seats in nest j. That one line makes holds count against every limit, with no change to `available`.
- The old `sell` check becomes `room`, which returns the class index once the sale fits. `sell` and `hold` both start with it, so they can't drift apart.
- `ticket`, `release` and `refund` are the three ways seats leave the held column or the sold column. They're `pub(crate)`: only the state machine you're about to write may call them, because only it knows whether a hold is still active.
- The table gains a `held` column.

Don't build yet: nothing calls `ticket`, `release` or `refund` until the next step, and Rust would warn that they're unused.

### Step 2: Write the state machine

Create `inventory/src/state.rs`. It's the longest file in the module, so read it in parts after you've typed it.

<!-- file: inventory/src/state.rs -->
~~~rust
use std::collections::BTreeMap;

use crate::leg::{Leg, class_index};

/// Milliseconds since the Unix epoch, as written in the command, never read
/// from this machine's clock.
pub type Millis = u64;

#[derive(Clone, Debug)]
pub enum Command {
    AddLeg {
        leg: String,
        seats: u32,
        allowance: u32,
        lower: [u32; 3],
    },
    Hold {
        leg: String,
        class: char,
        seats: u32,
        ttl: Millis,
    },
    Confirm {
        hold: u64,
    },
    Release {
        hold: u64,
    },
    /// Changes nothing but the clock, so holds can expire with no other traffic.
    Tick,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Outcome {
    Added,
    Held { hold: u64, deadline: Millis },
    Ticketed { hold: u64 },
    Released { hold: u64 },
    Refunded { hold: u64 },
    Ticked,
    Refused { reason: String },
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Status {
    Active,
    Ticketed,
    Released,
    Expired,
}

#[derive(Clone, Debug)]
struct Hold {
    leg: String,
    class: usize,
    seats: u32,
    deadline: Millis,
    status: Status,
}

#[derive(Debug, Default)]
pub struct Inventory {
    clock: Millis,
    legs: BTreeMap<String, Leg>,
    holds: BTreeMap<u64, Hold>,
    next_hold: u64,
}

impl Inventory {
    /// Apply one command at the time its log entry carries. Every replica
    /// that applies the same entries in the same order ends in the same state.
    pub fn apply(&mut self, now: Millis, command: &Command) -> Outcome {
        // Time only moves forward, even if a new leader's clock is behind.
        self.clock = self.clock.max(now);
        self.expire();
        match command {
            Command::AddLeg {
                leg,
                seats,
                allowance,
                lower,
            } => {
                if self.legs.contains_key(leg) {
                    return Outcome::Refused {
                        reason: format!("leg {leg} already exists"),
                    };
                }
                match Leg::new(*seats, *allowance, lower) {
                    Ok(new) => {
                        self.legs.insert(leg.clone(), new);
                        Outcome::Added
                    }
                    Err(e) => Outcome::Refused { reason: e },
                }
            }
            Command::Hold {
                leg,
                class,
                seats,
                ttl,
            } => {
                let Some(found) = self.legs.get_mut(leg) else {
                    return Outcome::Refused {
                        reason: format!("no leg {leg}"),
                    };
                };
                if let Err(e) = found.hold(*class, *seats) {
                    return Outcome::Refused {
                        reason: e.to_string(),
                    };
                }
                self.next_hold += 1;
                let deadline = self.clock + ttl;
                self.holds.insert(
                    self.next_hold,
                    Hold {
                        leg: leg.clone(),
                        class: class_index(*class).unwrap(),
                        seats: *seats,
                        deadline,
                        status: Status::Active,
                    },
                );
                Outcome::Held {
                    hold: self.next_hold,
                    deadline,
                }
            }
            Command::Confirm { hold } => self.confirm(*hold),
            Command::Release { hold } => self.release(*hold),
            Command::Tick => Outcome::Ticked,
        }
    }

    fn confirm(&mut self, id: u64) -> Outcome {
        let Some(hold) = self.holds.get_mut(&id) else {
            return Outcome::Refused {
                reason: format!("no hold {id}"),
            };
        };
        match hold.status {
            Status::Active => {
                hold.status = Status::Ticketed;
                self.legs
                    .get_mut(&hold.leg)
                    .unwrap()
                    .ticket(hold.class, hold.seats);
                Outcome::Ticketed { hold: id }
            }
            // A retried confirm gets the same answer and changes nothing.
            Status::Ticketed => Outcome::Ticketed { hold: id },
            other => Outcome::Refused {
                reason: format!("hold {id} is {other:?}"),
            },
        }
    }

    fn release(&mut self, id: u64) -> Outcome {
        let Some(hold) = self.holds.get_mut(&id) else {
            return Outcome::Refused {
                reason: format!("no hold {id}"),
            };
        };
        let leg = self.legs.get_mut(&hold.leg).unwrap();
        match hold.status {
            Status::Active => {
                hold.status = Status::Released;
                leg.release(hold.class, hold.seats);
                Outcome::Released { hold: id }
            }
            Status::Ticketed => {
                hold.status = Status::Released;
                leg.refund(hold.class, hold.seats);
                Outcome::Refunded { hold: id }
            }
            // Released or expired already: the seats are back on sale.
            Status::Released | Status::Expired => Outcome::Released { hold: id },
        }
    }

    /// Every active hold whose deadline has passed ends here, in one step.
    /// The deadline is exclusive: a hold is dead at its deadline.
    fn expire(&mut self) {
        for hold in self.holds.values_mut() {
            if hold.status == Status::Active && hold.deadline <= self.clock {
                hold.status = Status::Expired;
                self.legs
                    .get_mut(&hold.leg)
                    .unwrap()
                    .release(hold.class, hold.seats);
            }
        }
    }

    pub fn leg(&self, name: &str) -> Option<&Leg> {
        self.legs.get(name)
    }

    pub fn status(&self, hold: u64) -> Option<Status> {
        self.holds.get(&hold).map(|h| h.status)
    }

    /// A fingerprint of the whole state (FNV-1a over its debug form), so two
    /// replicas can be compared with one number.
    pub fn digest(&self) -> u64 {
        let text = format!("{self:?}");
        text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
            (hash ^ byte as u64).wrapping_mul(0x0000_0100_0000_01b3)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn add(leg: &str, seats: u32) -> Command {
        Command::AddLeg {
            leg: leg.into(),
            seats,
            allowance: 2,
            lower: [8, 5, 2],
        }
    }

    fn hold(leg: &str, class: char, seats: u32, ttl: Millis) -> Command {
        Command::Hold {
            leg: leg.into(),
            class,
            seats,
            ttl,
        }
    }

    #[test]
    fn holds_expire_at_their_deadline() {
        let mut inv = Inventory::default();
        inv.apply(0, &add("LOS-LHR", 10));
        assert_eq!(
            inv.apply(0, &hold("LOS-LHR", 'B', 3, 1000)),
            Outcome::Held {
                hold: 1,
                deadline: 1000
            }
        );
        inv.apply(400, &hold("LOS-LHR", 'Y', 2, 1000));
        println!("t=400\n{}", inv.leg("LOS-LHR").unwrap());
        assert_eq!(
            inv.apply(999, &Command::Confirm { hold: 1 }),
            Outcome::Ticketed { hold: 1 }
        );
        // A retry of the same confirm changes nothing.
        let before = inv.digest();
        assert_eq!(
            inv.apply(999, &Command::Confirm { hold: 1 }),
            Outcome::Ticketed { hold: 1 }
        );
        assert_eq!(inv.digest(), before);
        // Hold 2 dies at 1400, the moment any command carries that time.
        assert_eq!(
            inv.apply(1400, &Command::Confirm { hold: 2 }),
            Outcome::Refused {
                reason: "hold 2 is Expired".into()
            }
        );
        println!("t=1400\n{}", inv.leg("LOS-LHR").unwrap());
        let leg = inv.leg("LOS-LHR").unwrap();
        assert_eq!((leg.sold_total(), leg.held_total()), (3, 0));
    }
}
~~~

Then export it from `inventory/src/lib.rs`:

<!-- edit: inventory/src/lib.rs -->
~~~rust
mod leg;

pub use leg::{CLASSES, Leg, Refused, class_index};
~~~

Replace it with:

~~~rust
mod leg;
mod state;

pub use leg::{CLASSES, Leg, Refused, class_index};
pub use state::{Command, Inventory, Millis, Outcome, Status};
~~~

Now the parts:

- **`Command` and `Outcome`.** Each thing a client can ask for is one `Command` variant, and each answer is one `Outcome`. An outcome is data, never a panic or an `Err`: a refused hold is a normal answer the log must record, so a replay reproduces it. `Tick` changes nothing but the clock. The leader proposes one now and then, so holds expire even when nobody is buying.
- **`apply`.** It does three things in a fixed order. First the clock moves forward to `now`, but never back. Then every due hold expires. Then the command runs. Because expiry happens before the command, a confirm stamped at or after a hold's deadline finds it already expired.
- **`Hold`.** It asks the leg for room, then records the hold with `deadline = clock + ttl` and hands back the ID. IDs come from a counter in the state, not from randomness, so every replica gives the same hold the same number.
- **`confirm` and `release`.** These match on the hold's status. Each status has one answer, and the repeat cases return the same outcome as the first time: confirming a ticketed hold says `Ticketed`, releasing a released one says `Released`. Releasing a *ticketed* hold is a refund, which takes the seats out of `sold`.
- **`expire`.** It walks every hold and ends the active ones whose deadline is at or before the clock. Hold on to that "walks every hold": lesson 05 measures what it costs.
- **`digest`.** It hashes the state's `Debug` text with FNV-1a, a tiny non-cryptographic hash. That only works because every collection in the state is a `BTreeMap`, which iterates in key order. A `HashMap` iterates in a different order in each process, so two identical states would give different digests.

The test at the bottom runs one hold through its life. Two holds are taken on a 10-seat leg with a booking limit of 12. Hold 1, 3 in `B`, is confirmed at 999 ms, one millisecond before its deadline, and then confirmed again, as a client that lost the reply would. Hold 2, 2 in `Y`, made at 400 ms with a 1-second TTL, is confirmed at 1,400 ms: exactly its deadline.

### Step 3: Watch a hold expire

~~~bash
cargo test --locked --manifest-path inventory/Cargo.toml holds_expire -- --nocapture
~~~

<!-- run: cargo test --locked --manifest-path inventory/Cargo.toml holds_expire -- --nocapture -->

~~~text
   Compiling inventory v0.1.0 (/home/ada/switchyard-reservations/inventory)
    Finished `test` profile [unoptimized + debuginfo] target(s) in 0.58s
     Running unittests src/lib.rs (inventory/target/debug/build/inventory/dd9d68b6a0e19d1e/out/inventory-dd9d68b6a0e19d1e)

running 1 test
t=400
class  limit  sold  held  nest-used  available
  Y      12     0     2          5          7
  M       8     0     0          3          5
  B       5     0     3          3          2
  Q       2     0     0          0          2
seats 10, booking limit 12, sold 0, held 5
t=1400
class  limit  sold  held  nest-used  available
  Y      12     0     0          3          9
  M       8     0     0          3          5
  B       5     3     0          3          2
  Q       2     0     0          0          2
seats 10, booking limit 12, sold 3, held 0
test state::tests::holds_expire_at_their_deadline ... ok

test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 2 filtered out; finished in 0.00s
~~~

At 400 ms, 5 seats are held and none sold. `Y` can still sell 7 = 12 − 5, and `B`'s nest has 3 used of 5. At 1,400 ms, hold 1 is sold (`B` shows 3 sold), hold 2 has expired, its 2 `Y` seats are back on sale, and `held` is 0. Nothing ran on a timer: the expiry happened because an entry stamped 1,400 arrived.

Predict before you look further: if `expire` used `<` instead of `<=`, which assertion would fail? (Step 6 checks.)

### Step 4: Check the seat equation under random traffic

Like the nest rule, the seat equation deserves a model test. This one runs 300 seeded runs of 300 random entries over two legs, with holds, confirms and releases of random hold IDs (some of them don't exist), ticks, and time jumping forward by up to 200 ms per entry. After every entry it checks three things on each leg:

- sold + held + available(`Y`) equals the booking limit;
- the leg's `held` count equals the seats in the holds the state says are active, so no hold leaks seats;
- no active hold is past its deadline.

The test reuses `Rng` from lesson 01's tests, so make that test module visible to the rest of the crate. In `inventory/src/leg.rs`:

<!-- edit: inventory/src/leg.rs -->
~~~rust
#[cfg(test)]
mod tests {
    use super::*;
~~~

Replace it with:

~~~rust
#[cfg(test)]
pub(crate) mod tests {
    use super::*;
~~~

Then add the test to `inventory/src/state.rs`:

<!-- edit: inventory/src/state.rs -->
~~~rust
    use super::*;
~~~

Replace it with:

~~~rust
    use super::*;
    use crate::leg::tests::Rng;
~~~

<!-- edit: inventory/src/state.rs -->
~~~rust
        assert_eq!((leg.sold_total(), leg.held_total()), (3, 0));
    }
}
~~~

Replace it with:

~~~rust
        assert_eq!((leg.sold_total(), leg.held_total()), (3, 0));
    }

    #[test]
    fn sold_plus_held_plus_available_is_the_booking_limit() {
        for seed in 1..=300 {
            let mut rng = Rng::new(seed);
            let mut inv = Inventory::default();
            let legs = ["A", "B"];
            for leg in legs {
                inv.apply(0, &add(leg, 6 + rng.below(6)));
            }
            let mut now = 0;
            for _ in 0..300 {
                now += rng.below(200) as u64;
                let leg = legs[rng.below(2) as usize];
                let command = match rng.below(5) {
                    0 | 1 => hold(
                        leg,
                        "YMBQ".as_bytes()[rng.below(4) as usize] as char,
                        1 + rng.below(3),
                        100 + rng.below(900) as u64,
                    ),
                    2 => Command::Confirm {
                        hold: 1 + rng.below(inv.next_hold as u32 + 1) as u64,
                    },
                    3 => Command::Release {
                        hold: 1 + rng.below(inv.next_hold as u32 + 1) as u64,
                    },
                    _ => Command::Tick,
                };
                inv.apply(now, &command);
                for name in legs {
                    let leg = inv.leg(name).unwrap();
                    assert_eq!(
                        leg.sold_total() + leg.held_total() + leg.available(0),
                        leg.booking_limit(),
                        "seed {seed} leg {name} after {command:?}\n{leg}"
                    );
                    let active: u32 = inv
                        .holds
                        .values()
                        .filter(|h| h.leg == name && h.status == Status::Active)
                        .map(|h| h.seats)
                        .sum();
                    assert_eq!(active, leg.held_total(), "seed {seed}: held seats leaked");
                    assert!(
                        inv.holds
                            .values()
                            .all(|h| h.status != Status::Active || h.deadline > inv.clock)
                    );
                }
            }
        }
        println!("300 seeded runs kept sold + held + available equal to the booking limit");
    }
}
~~~

~~~bash
cargo test --locked --quiet --manifest-path inventory/Cargo.toml sold_plus -- --nocapture
~~~

<!-- run: cargo test --locked --quiet --manifest-path inventory/Cargo.toml sold_plus -- --nocapture -->

~~~text

running 1 test
300 seeded runs kept sold + held + available equal to the booking limit
.
test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 3 filtered out; finished in 1.86s
~~~

90,000 entries, and the equation held after every one. It takes about two seconds in a debug build, because each entry walks every hold ever made. Remember that number too.

### Step 5: Replay one log on two replicas

Now the property the capstone depends on. The test builds a five-entry log stamped with real times, the way a leader would: add a leg, hold 2 seats with a 50 ms TTL, hold 1 more, confirm both, 20 and 30 ms later. Replica A applies it straight through. Replica B pauses for 100 ms before the confirms, like a follower whose disk stalled while catching up. By the time B applies them, 100 ms of real time have passed, twice the TTL.

Add the test to `inventory/src/state.rs`:

<!-- edit: inventory/src/state.rs -->
~~~rust
    use crate::leg::tests::Rng;
~~~

Replace it with:

~~~rust
    use crate::leg::tests::Rng;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};
~~~

<!-- edit: inventory/src/state.rs -->
~~~rust
        println!("300 seeded runs kept sold + held + available equal to the booking limit");
    }
}
~~~

Replace it with:

~~~rust
        println!("300 seeded runs kept sold + held + available equal to the booking limit");
    }

    #[test]
    fn replicas_agree_when_time_comes_from_the_log() {
        let start = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        // A short log, stamped by the leader as it proposed each command.
        let log = [
            (start, add("LOS-LHR", 10)),
            (start, hold("LOS-LHR", 'Y', 2, 50)),
            (start + 10, hold("LOS-LHR", 'M', 1, 50)),
            (start + 20, Command::Confirm { hold: 1 }),
            (start + 30, Command::Confirm { hold: 2 }),
        ];
        // Apply the log; `stall` is a pause before the confirms, like a
        // follower whose disk stalled halfway through catching up.
        let replay = |stall: u64| {
            let mut inv = Inventory::default();
            let mut outcomes = Vec::new();
            for (i, (now, command)) in log.iter().enumerate() {
                if i == 3 {
                    std::thread::sleep(Duration::from_millis(stall));
                }
                outcomes.push(inv.apply(*now, command));
            }
            (inv.digest(), outcomes)
        };
        let (a, a_out) = replay(0);
        let (b, b_out) = replay(100);
        println!("replica A digest {a:016x} {:?}", a_out.last().unwrap());
        println!("replica B digest {b:016x} {:?}", b_out.last().unwrap());
        assert_eq!(a_out, b_out, "replicas gave clients different answers");
        assert_eq!(a, b, "replicas diverged");
    }
}
~~~

~~~bash
cargo test --locked --quiet --manifest-path inventory/Cargo.toml replicas -- --nocapture
~~~

<!-- run: cargo test --locked --quiet --manifest-path inventory/Cargo.toml replicas -- --nocapture -->

~~~text

running 1 test
replica A digest b9d12b16c767b4be Ticketed { hold: 2 }
replica B digest b9d12b16c767b4be Ticketed { hold: 2 }
.
test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 4 filtered out; finished in 0.10s
~~~

Same digest, same answers: both replicas ticketed both holds. Your digest will be a different number, because the log's times come from your clock when the test starts, but A's and B's must match. The 100 ms stall changed nothing, because the only times `apply` ever sees are the ones written in the entries.

### Step 6: Break it twice

**First, read the wall clock.** This is the mistake the lesson is about, and it's easy to make: "expire holds whose deadline is before now" reads naturally as `SystemTime::now()`. In `apply`, replace the first line with this:

~~~rust
        let _ = now;
        self.clock = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
~~~

~~~bash
cargo test --locked --quiet --manifest-path inventory/Cargo.toml replicas
~~~

~~~text

running 1 test
state::tests::replicas_agree_when_time_comes_from_the_log --- FAILED

failures:

---- state::tests::replicas_agree_when_time_comes_from_the_log stdout ----
replica A digest c0a422df740691af Ticketed { hold: 2 }
replica B digest bedc368204b9cbc8 Refused { reason: "hold 2 is Expired" }

thread 'state::tests::replicas_agree_when_time_comes_from_the_log' (129) panicked at src/state.rs:362:9:
assertion `left == right` failed: replicas gave clients different answers
  left: [Added, Held { hold: 1, deadline: 1798015324621 }, Held { hold: 2, deadline: 1798015324621 }, Ticketed { hold: 1 }, Ticketed { hold: 2 }]
 right: [Added, Held { hold: 1, deadline: 1798015324621 }, Held { hold: 2, deadline: 1798015324621 }, Refused { reason: "hold 1 is Expired" }, Refused { reason: "hold 2 is Expired" }]
note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace


failures:
    state::tests::replicas_agree_when_time_comes_from_the_log

test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 4 filtered out; finished in 0.10s

error: test failed, to rerun pass `--lib`
~~~

Replica A ticketed both holds. Replica B, after its stall, found it was already past their deadlines by its own clock and refused both: `hold 1 is Expired`. Same log, same order, two different answers sent to clients, and two different states. In the capstone, a client would be told "ticketed" by one leader, and after a failover the next leader would have the seats back on sale. Put the line back.

**Second, make the deadline inclusive.** In `expire`, change `hold.deadline <= self.clock` to `hold.deadline < self.clock`, and run the expiry test:

~~~bash
cargo test --locked --quiet --manifest-path inventory/Cargo.toml holds_expire
~~~

~~~text

running 1 test
state::tests::holds_expire_at_their_deadline --- FAILED

failures:

---- state::tests::holds_expire_at_their_deadline stdout ----
t=400
class  limit  sold  held  nest-used  available
  Y      12     0     2          5          7
  M       8     0     0          3          5
  B       5     0     3          3          2
  Q       2     0     0          0          2
seats 10, booking limit 12, sold 0, held 5

thread 'state::tests::holds_expire_at_their_deadline' (123) panicked at src/state.rs:262:9:
assertion `left == right` failed
  left: Ticketed { hold: 2 }
 right: Refused { reason: "hold 2 is Expired" }
note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace


failures:
    state::tests::holds_expire_at_their_deadline

test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 4 filtered out; finished in 0.00s

error: test failed, to rerun pass `--lib`
~~~

Hold 2 was confirmed at exactly 1,400, its deadline, and with `<` it was still alive. Either choice could be made to work, but it has to be one choice, written down, and used everywhere: the checkout page that says "you have 15 minutes" and the inventory have to agree on what happens at minute 15. Here the rule is "dead at the deadline". Change it back.

### Step 7: Run everything

~~~bash
cargo test --locked --quiet --manifest-path inventory/Cargo.toml
~~~

<!-- run: cargo test --locked --quiet --manifest-path inventory/Cargo.toml -->

~~~text

running 5 tests
.....
test result: ok. 5 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 1.93s


running 0 tests

test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
~~~

Five tests: the two nest tests from lesson 01, and the expiry, seat-equation and replica tests from this one.

## Check it

- `holds_expire_at_their_deadline` shows hold 2 expiring at 1,400 ms with `held 0` afterwards.
- The seat-equation test reports 300 runs.
- Both replicas print the same digest.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| The replicas print different digests | Something in `apply` reads the wall clock, a random number or a `HashMap`. Search `state.rs` for `SystemTime`, `rand` and `HashMap` |
| `held seats leaked` | A path changed a hold's status without calling `release` or `ticket` on its leg, or called it twice |
| `hold 2 is Expired` missing in Step 3 | `expire` runs after the command instead of before it, or compares with `<` |
| `attempt to subtract with overflow` in `release` or `refund` | A hold's seats were given back twice. Check that each status change happens once |
| `unused import: crate::leg::tests::Rng` | You added the import before the test that uses it. It goes away after Step 4 |

Next: [Track an order from offer to boarding](03-track-an-order.md).
