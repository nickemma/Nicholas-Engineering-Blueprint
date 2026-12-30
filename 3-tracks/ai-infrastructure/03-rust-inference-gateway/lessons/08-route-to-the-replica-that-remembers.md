# 08 Route to the replica that remembers

> A Rust inference gateway · Week 4 · About 6 hours

## The problem

One model server isn't enough, so you start a second one. Your gateway knows a single address, so you put a load balancer in front of the two, and it takes turns: first request here, second request there.

That works for a web server, where every copy is as good as the other. A model server remembers. After it has read a prompt, it keeps the KV cache of it (you built one in [Serving and scaling models, lesson 01](../../02-serving-and-scaling-models/lessons/01-what-a-model-server-does.md)). If the next prompt starts with the same text, the server skips that part. On this lesson's small model, a question about a manual of 322 tokens looks like this:

| | Tokens read | First token |
|---|---|---|
| The replica has never seen the manual | 322 | 2.28 s |
| It has just read it | 1 | 0.04 s |

A load balancer that takes turns sends half of your questions to the replica that hasn't seen the manual. You pay for memory you don't use.

So send each request to the replica that remembers? Not always. Perhaps ten others are waiting there already. And that memory has a second reader you didn't invite: another tenant, with a stopwatch.

## The mental model

~~~text
client → gateway ──────→ router ──┬→ replica 0   slot 0 [manual A ......]
         who is it?      where?   │              slot 1 [manual B ....]
         may it spend?            └→ replica 1   slot 0 [manual C .......]
                                                 slot 1 [empty]
~~~

A llama.cpp server has a fixed number of **slots**. Each one runs one request at a time, and keeps that request's prompt in its KV cache until the next one overwrites it. Servers like vLLM keep blocks of many prompts in one pool, until the GPU's memory is full. The details differ, the question is the same: *where is most of this prompt already?*

The router can't look inside. It only knows what it sent where, so it keeps its own picture of every slot. The picture can be wrong. Then the server reads a prompt that the router thought it knew, and an answer comes later. It never gets wrong.

Two measurements of the real server shape everything below:

- **A replica doesn't read prompts side by side.** Two prompts of 477 tokens arrived together. Alone, one takes 3.9 s. Together, both got their first token after 7.8 s.
- **While it reads, it hardly writes.** An answer in progress on the same replica fell from 30 tokens a second to 2.

Reading is what's expensive, and everybody on that replica waits for it. So count it.

## The pattern

Give every place a price, in bytes that somebody will have to read, and take the cheapest:

~~~text
price = what this replica still has to read          I wait for that
      + what it would have to read of my prompt      I wait for that, too
      + what its slot would have to forget           somebody waits for that later
~~~

## Build it

### Step 1: Prompts you can compare

The router has to answer "how much of this prompt is in that slot?" It could keep the prompts themselves. But then it would hold every tenant's texts, and compare up to 16 KB per slot for each request.

Instead it cuts a prompt into blocks of 256 bytes, and keeps one number for each: a hash of *everything up to the end of that block*. If two prompts have the same third number, their first 768 bytes are the same.

Three things in the code are new:

- **`Hasher`** takes bytes with `write`, and `finish` returns the number so far. It doesn't reset anything, so you can go on writing. That gives you the chain for free.
- **`RandomState`** makes hashers with a random key, a new one for each start of the program. Nobody outside can prepare two prompts with the same number.
- **`as_chunks::<256>()`** cuts a slice into arrays of 256 bytes, and hands you the rest that didn't fill one. The router ignores the rest.

The tenant's name goes in first. So two tenants never share a number, not even for the same text. You'll see why that matters in "Break it".

<!-- file: src/placement.rs -->
~~~rust
//! Which replica, and which of its slots, should read this prompt?

use std::{
    cmp::Reverse,
    hash::{BuildHasher, Hash, Hasher, RandomState},
};

const BLOCK: usize = 256;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Policy {
    RoundRobin,
    LeastBusy,
    Prefix,
    LeastWork,
}

impl Policy {
    pub fn named(name: &str) -> Option<Self> {
        Some(match name {
            "round-robin" => Self::RoundRobin,
            "least-busy" => Self::LeastBusy,
            "prefix" => Self::Prefix,
            "least-work" => Self::LeastWork,
            _ => return None,
        })
    }
}

/// One number for each full block of a prompt. Each number depends on everything
/// before it, so two prompts share number n only if they agree up to there.
pub struct Print {
    blocks: Vec<u64>,
    bytes: usize,
}

#[derive(Default)]
pub struct Printer(RandomState);

impl Printer {
    pub fn print(&self, tenant: &str, prompt: &str) -> Print {
        let mut hasher = self.0.build_hasher();
        tenant.hash(&mut hasher);
        let (full, _rest) = prompt.as_bytes().as_chunks::<BLOCK>();
        let blocks = full.iter().map(|block| {
            hasher.write(block);
            hasher.finish()
        });
        Print {
            blocks: blocks.collect(),
            bytes: prompt.len(),
        }
    }
}

#[derive(Clone, Default)]
struct Slot {
    holds: Vec<u64>,
    busy: bool,
    used: u64,
}

impl Slot {
    fn known(&self, prompt: &Print) -> usize {
        let same = self.holds.iter().zip(&prompt.blocks);
        same.take_while(|(held, wanted)| held == wanted).count() * BLOCK
    }
}

#[derive(Default)]
struct Replica {
    slots: Vec<Slot>,
    /// Bytes of prompt it was given and hasn't finished reading.
    unread: usize,
    used: u64,
}

impl Replica {
    fn busy(&self) -> usize {
        self.slots.iter().filter(|slot| slot.busy).count()
    }

    /// The free slot that knows most of this prompt. If they know equally much,
    /// the one that has been idle longest.
    fn best(&self, prompt: &Print) -> Option<(usize, usize)> {
        let free = self.slots.iter().enumerate().filter(|(_, slot)| !slot.busy);
        free.map(|(index, slot)| (index, slot.known(prompt), slot.used))
            .max_by_key(|&(_, known, used)| (known, Reverse(used)))
            .map(|(index, known, _)| (index, known))
    }

    /// What this slot would forget. Somebody will have to send that again.
    fn lost(&self, slot: usize, known: usize) -> usize {
        self.slots[slot].holds.len() * BLOCK - known
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Place {
    pub replica: usize,
    pub slot: usize,
    /// How much of the prompt this slot should still have, in bytes.
    pub known: usize,
    unread: usize,
}

pub struct Fleet {
    policy: Policy,
    replicas: Vec<Replica>,
    clock: u64,
}

impl Fleet {
    pub fn new(policy: Policy, replicas: usize, slots: usize) -> Self {
        let replica = || Replica {
            slots: vec![Slot::default(); slots],
            ..Replica::default()
        };
        Self {
            policy,
            replicas: (0..replicas).map(|_| replica()).collect(),
            clock: 0,
        }
    }

    pub fn place(&mut self, prompt: &Print, avoid: &[usize]) -> Option<Place> {
        let open = self.replicas.iter().enumerate();
        let open = open.filter(|(index, _)| !avoid.contains(index));
        let place = open
            .filter_map(|(index, replica)| {
                let (slot, known) = replica.best(prompt)?;
                let unread = prompt.bytes - known;
                let cost = match self.policy {
                    Policy::RoundRobin => 0,
                    Policy::LeastBusy => replica.busy(),
                    Policy::Prefix => unread,
                    Policy::LeastWork => replica.unread + unread + replica.lost(slot, known),
                };
                let place = Place {
                    replica: index,
                    slot,
                    known,
                    unread,
                };
                Some((cost, replica.used, place))
            })
            // Equally good? Then the one that was chosen longest ago.
            .min_by_key(|&(cost, used, _)| (cost, used))?
            .2;
        self.clock += 1;
        let replica = &mut self.replicas[place.replica];
        replica.used = self.clock;
        replica.unread += place.unread;
        replica.slots[place.slot] = Slot {
            holds: prompt.blocks.clone(),
            busy: true,
            used: self.clock,
        };
        Some(place)
    }

    /// The first byte of the answer is here, so the whole prompt has been read.
    pub fn read(&mut self, place: &Place) {
        self.replicas[place.replica].unread -= place.unread;
    }

    /// The request is over. If its prompt was never read to the end, nobody
    /// knows what the slot holds now.
    pub fn leave(&mut self, place: &Place, read: bool) {
        if !read {
            self.read(place);
            self.replicas[place.replica].slots[place.slot].holds.clear();
        }
        self.replicas[place.replica].slots[place.slot].busy = false;
    }

    /// This replica failed. If it comes back, it comes back empty.
    pub fn forget(&mut self, replica: usize) {
        for slot in &mut self.replicas[replica].slots {
            slot.holds.clear();
        }
    }

    pub fn busy(&self) -> Vec<usize> {
        self.replicas.iter().map(Replica::busy).collect()
    }
}
~~~

<!-- edit: src/lib.rs -->
~~~rust
pub mod gateway;
pub mod protocol;
~~~

Replace it with:

~~~rust
pub mod gateway;
pub mod placement;
pub mod protocol;
~~~

Read `place` slowly. Every policy uses the same slot *within* a replica: the free one that knows most. They only differ in the price of a replica:

| Policy | Price | Knows about |
|---|---|---|
| `RoundRobin` | nothing, so the one chosen longest ago wins | turns |
| `LeastBusy` | requests running there | load |
| `Prefix` | bytes of mine it hasn't read | memory |
| `LeastWork` | the three parts from above | both |

And look at when the picture changes. `place` writes the new prompt down at once, although the server hasn't read it yet: a second request must not count on the slot's old content. If the request ends before the first byte of the answer, nobody knows how far the server got, so `leave` forgets the slot. A server that failed has lost everything, so `forget` clears all of its slots.

### Step 2: Try it on fleets you don't have

A real run takes minutes and two replicas. The placement code doesn't know that, though. It only sees calls. So call it from a small simulation, which jumps from one event to the next:

<!-- file: examples/sim.rs -->
~~~rust
//! A made-up day at a made-up fleet, with the real placement code.
//!
//! One byte of prompt takes a millisecond to read, and a replica reads one prompt
//! at a time. An answer takes half a second to write.

use std::{cmp::Reverse, collections::BinaryHeap};

use switchyard_inference::placement::{Fleet, Place, Policy, Printer};

const REQUESTS: usize = 400;
const ANSWER: usize = 500;

struct Day {
    what: &'static str,
    replicas: usize,
    slots: usize,
    documents: usize,
    at_once: usize,
    /// Every second request is a long text of its own behind a short shared start.
    pastes: bool,
}

/// A small random number generator (xorshift), so that every run is the same.
struct Dice(u64);

impl Dice {
    fn roll(&mut self, sides: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % sides as u64) as usize
    }
}

#[derive(PartialEq, Eq, PartialOrd, Ord)]
enum Event {
    Read(usize),
    Done(usize),
}

/// The share of prompt text that was read, and every wait for a first token.
fn simulate(day: &Day, policy: Policy, seed: u64) -> (f64, Vec<usize>, usize) {
    let mut fleet = Fleet::new(policy, day.replicas, day.slots);
    let printer = Printer::default();
    let mut dice = Dice(seed);
    let mut free_at = vec![0; day.replicas];
    let mut events = BinaryHeap::new();
    let mut places: Vec<Place> = Vec::new();
    let (mut waits, mut read, mut sent) = (Vec::new(), 0, 0);
    let (mut now, mut running) = (0, 0);
    loop {
        while running < day.at_once && places.len() < REQUESTS {
            let id = places.len();
            let prompt = if day.pastes && dice.roll(2) == 0 {
                format!("{:<512}{id:<2000}", "the house rules")
            } else {
                format!("{:<2500}", dice.roll(day.documents))
            };
            let print = printer.print("acme", &prompt);
            let place = fleet.place(&print, &[]).expect("a free slot");
            let unread = prompt.len() - place.known;
            let done = free_at[place.replica].max(now) + unread;
            free_at[place.replica] = done;
            waits.push(done - now);
            read += unread;
            sent += prompt.len();
            events.push(Reverse((done, Event::Read(id))));
            places.push(place);
            running += 1;
        }
        let Some(Reverse((time, event))) = events.pop() else {
            break;
        };
        now = time;
        match event {
            Event::Read(id) => {
                fleet.read(&places[id]);
                events.push(Reverse((now + ANSWER, Event::Done(id))));
            }
            Event::Done(id) => {
                fleet.leave(&places[id], true);
                running -= 1;
            }
        }
    }
    (read as f64 / sent as f64, waits, now)
}

fn main() {
    let days = [
        Day {
            what: "2 replicas with 4 slots, 6 documents, 3 at once",
            replicas: 2,
            slots: 4,
            documents: 6,
            at_once: 3,
            pastes: false,
        },
        Day {
            what: "8 replicas with 4 slots, 24 documents, 12 at once",
            replicas: 8,
            slots: 4,
            documents: 24,
            at_once: 12,
            pastes: false,
        },
        Day {
            what: "2 replicas with 3 slots, 3 documents and pastes, 2 at once",
            replicas: 2,
            slots: 3,
            documents: 3,
            at_once: 2,
            pastes: true,
        },
    ];
    for day in &days {
        println!("{}", day.what);
        println!("               read   first token p50     p95     took");
        for name in ["round-robin", "least-busy", "prefix", "least-work"] {
            let policy = Policy::named(name).expect("a policy");
            let (mut share, mut waits, mut took) = (0.0, Vec::new(), 0);
            for seed in 1..=10 {
                let (read, wait, end) = simulate(day, policy, seed);
                share += read / 10.0;
                waits.extend(wait);
                took += end / 10;
            }
            waits.sort_unstable();
            let at = |percent: usize| waits[waits.len() * percent / 100] as f64 / 1000.0;
            println!(
                "  {name:12} {:4.0}% {:13.1} s {:5.1} s {:6} s",
                share * 100.0,
                at(50),
                at(95),
                took / 1000
            );
        }
    }
}
~~~

Files in `examples/` can use your library, and aren't part of it.

~~~bash
cargo run --release --example sim
~~~

~~~text
2 replicas with 4 slots, 6 documents, 3 at once
               read   first token p50     p95     took
  round-robin    56%           2.5 s   5.6 s    366 s
  least-busy     52%           2.2 s   4.5 s    316 s
  prefix         31%           0.2 s   3.9 s    228 s
  least-work     31%           0.2 s   2.5 s    215 s
8 replicas with 4 slots, 24 documents, 12 at once
               read   first token p50     p95     took
  round-robin    90%           2.8 s   5.0 s    122 s
  least-busy     89%           2.8 s   4.5 s    117 s
  prefix         45%           2.2 s   4.3 s     80 s
  least-work     48%           2.3 s   2.8 s     74 s
2 replicas with 3 slots, 3 documents and pastes, 2 at once
               read   first token p50     p95     took
  round-robin    63%           2.0 s   3.5 s    449 s
  least-busy     58%           2.0 s   2.5 s    393 s
  prefix         47%           2.0 s   3.5 s    392 s
  least-work     48%           2.0 s   2.5 s    361 s
~~~

Take the second table, the big fleet:

- **The first two know nothing about memory**, and make the fleet read about 90% of everything it's sent.
- **`prefix` halves that.** But one request in twenty waits 4.3 seconds, almost as long as before. It queues behind the replica that remembers, even when another one is free.
- **`least-work` reads nearly as little, and the long waits are gone.**

In the third table, half of the requests are long texts of their own behind a short common start, like the house rules of a chat assistant. There, `prefix` takes as long as `least-busy`: it queues for seconds to save half a second.

A simulation shows what follows from its rules. Whether the rules are right, only the real thing can tell. That's step 6.

Now pin down each decision with a test:

<!-- file: tests/placement.rs -->
~~~rust
use switchyard_inference::placement::{Fleet, Policy, Printer};

fn prompt(name: &str) -> String {
    format!("{name:<2000}")
}

#[test]
fn a_prompt_is_known_as_far_as_it_agrees() {
    let printer = Printer::default();
    let mut fleet = Fleet::new(Policy::LeastWork, 1, 1);
    let mut known = |tenant: &str, text: &str| {
        let place = fleet.place(&printer.print(tenant, text), &[]).unwrap();
        fleet.read(&place);
        fleet.leave(&place, true);
        place.known
    };
    let manual = prompt("manual");
    assert_eq!(known("acme", &format!("{manual}first question")), 0);
    assert_eq!(known("acme", &format!("{manual}second question")), 1792);
    assert_eq!(known("acme", &format!("X{manual}")), 0, "a new first byte");
    assert_eq!(
        known("acme", &manual),
        0,
        "the slot holds its last prompt only"
    );
    assert_eq!(known("hooli", &manual), 0, "found another tenant's prompt");
}

#[test]
fn round_robin_forgets_what_prefix_finds() {
    for (policy, expected) in [(Policy::RoundRobin, 0), (Policy::Prefix, 2 * 1792)] {
        let printer = Printer::default();
        let mut fleet = Fleet::new(policy, 2, 1);
        let mut known = 0;
        for name in ["one", "two", "two", "one"].map(prompt) {
            let place = fleet.place(&printer.print("acme", &name), &[]).unwrap();
            fleet.read(&place);
            fleet.leave(&place, true);
            known += place.known;
        }
        assert_eq!(known, expected, "{policy:?}");
    }
}

/// Both slots of replica 0 know the short start that everybody shares, and nothing
/// else. One of them is reading a long prompt.
fn popular_start(policy: Policy) -> usize {
    let printer = Printer::default();
    let mut fleet = Fleet::new(policy, 2, 2);
    let rules = format!("{:<512}", "the house rules");
    let paste = |text: &str| printer.print("acme", &format!("{rules}{text:<2000}"));
    let warm: Vec<_> = (0..2)
        .map(|_| fleet.place(&printer.print("acme", &rules), &[1]).unwrap())
        .collect();
    for place in &warm {
        fleet.read(place);
        fleet.leave(place, true);
    }
    let first = fleet.place(&paste("a long text"), &[1]).unwrap();
    assert_eq!((first.replica, first.known), (0, 512));
    fleet.place(&paste("another one"), &[]).unwrap().replica
}

#[test]
fn a_queue_can_cost_more_than_a_prefix_saves() {
    assert_eq!(popular_start(Policy::Prefix), 0);
    assert_eq!(
        popular_start(Policy::LeastWork),
        1,
        "queued behind a prefix"
    );
}

#[test]
fn an_empty_slot_is_better_than_someone_elses_document() {
    let printer = Printer::default();
    let mut fleet = Fleet::new(Policy::LeastWork, 2, 2);
    // Replica 1 knows two documents and has nothing to do.
    for name in ["one", "two"].map(prompt) {
        let place = fleet.place(&printer.print("acme", &name), &[0]).unwrap();
        fleet.read(&place);
        fleet.leave(&place, true);
    }
    // Replica 0 has an empty slot, and a little left to read.
    let little = format!("{:<300}", "little");
    fleet.place(&printer.print("acme", &little), &[1]).unwrap();
    let place = fleet.place(&printer.print("acme", &prompt("three")), &[]);
    let replica = place.unwrap().replica;
    assert_eq!(replica, 0, "threw out a document to save a short wait");
}

#[test]
fn a_prompt_that_was_never_read_is_not_remembered() {
    let printer = Printer::default();
    let mut fleet = Fleet::new(Policy::LeastWork, 1, 1);
    let print = printer.print("acme", &prompt("manual"));
    let place = fleet.place(&print, &[]).unwrap();
    assert!(fleet.place(&print, &[]).is_none(), "one slot, taken twice");
    fleet.leave(&place, false);
    let place = fleet.place(&print, &[]).unwrap();
    assert_eq!(place.known, 0, "remembered a prompt that wasn't read");
    fleet.read(&place);
    fleet.leave(&place, true);
    fleet.forget(0);
    assert_eq!(
        fleet.place(&print, &[]).unwrap().known,
        0,
        "it came back empty"
    );
}
~~~

<!-- run: cargo test --locked --test placement -->

### Step 3: The router

It speaks the same protocol as the model server, so the gateway can't tell the difference. `/apply-template` and `/tokenize` go to any replica that answers. A chat goes to the best place:

- **`id_slot`** tells llama.cpp which slot to use. Without it, the server picks one itself, and the router's picture is worthless.
- **`cache_prompt`** says whether the server may reuse what's in that slot. The router allows it only if it recognised the start of the prompt. And because the tenant is part of each number, that's always the same tenant's.

<!-- file: src/router.rs -->
~~~rust
//! One address for several copies of the model.

use std::{
    net::SocketAddr,
    sync::{Arc, Mutex, MutexGuard},
    time::Duration,
};

use async_stream::stream;
use axum::{
    Json, Router,
    body::{Body, Bytes, to_bytes},
    extract::{Request, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use reqwest::{Client, redirect::Policy as Redirect};
use serde_json::{Value, json};

use crate::placement::{Fleet, Place, Policy, Printer};

pub const TENANT: &str = "x-switchyard-tenant";
const MAX_BODY: usize = 128 * 1024;

pub struct Pool {
    client: Client,
    origins: Vec<String>,
    fleet: Mutex<Fleet>,
    printer: Printer,
}

/// A request's hold on its slot. It gives the slot back, whichever way the request ends.
struct Seat {
    pool: Arc<Pool>,
    place: Place,
    read: bool,
}

impl Seat {
    fn answered(&mut self) {
        if !self.read {
            self.read = true;
            self.pool.fleet().read(&self.place);
        }
    }
}

impl Drop for Seat {
    fn drop(&mut self) {
        self.pool.fleet().leave(&self.place, self.read);
    }
}

impl Pool {
    pub fn new(
        replicas: &[SocketAddr],
        slots: usize,
        policy: Policy,
    ) -> Result<Arc<Self>, &'static str> {
        if replicas.is_empty() || !(1..=64).contains(&slots) {
            return Err("give at least one replica, and 1 to 64 slots");
        }
        if !replicas.iter().all(|address| address.ip().is_loopback()) {
            return Err("replicas must be on loopback");
        }
        let client = Client::builder()
            .no_proxy()
            .redirect(Redirect::none())
            .connect_timeout(Duration::from_secs(1))
            .build()
            .map_err(|_| "could not build the client")?;
        Ok(Arc::new(Self {
            client,
            origins: replicas.iter().map(|at| format!("http://{at}")).collect(),
            fleet: Mutex::new(Fleet::new(policy, replicas.len(), slots)),
            printer: Printer::default(),
        }))
    }

    fn fleet(&self) -> MutexGuard<'_, Fleet> {
        self.fleet
            .lock()
            .expect("nothing panics while it holds the fleet")
    }

    async fn send(&self, replica: usize, path: &str, body: Bytes) -> Option<reqwest::Response> {
        let request = self
            .client
            .post(format!("{}{path}", self.origins[replica]))
            .header(header::CONTENT_TYPE, "application/json")
            .body(body);
        match request.send().await {
            // A replica that is still loading its model says 503.
            Ok(response) if response.status() != StatusCode::SERVICE_UNAVAILABLE => Some(response),
            _ => None,
        }
    }
}

pub fn routes(pool: Arc<Pool>) -> Router {
    Router::new()
        .route("/v1/chat/completions", post(chat))
        .route("/apply-template", post(anywhere))
        .route("/tokenize", post(anywhere))
        .route("/metrics", get(metrics))
        .with_state(pool)
}

fn refuse(status: StatusCode, why: &'static str) -> Response {
    let body = Json(json!({ "error": why }));
    if status == StatusCode::SERVICE_UNAVAILABLE {
        return (status, [(header::RETRY_AFTER, "1")], body).into_response();
    }
    (status, body).into_response()
}

/// Every replica has the same template and tokenizer, so any of them can answer.
async fn anywhere(State(pool): State<Arc<Pool>>, request: Request) -> Response {
    let path = request.uri().path().to_owned();
    let Ok(body) = to_bytes(request.into_body(), MAX_BODY).await else {
        return refuse(StatusCode::BAD_REQUEST, "unreadable or too large");
    };
    for replica in 0..pool.origins.len() {
        if let Some(response) = pool.send(replica, &path, body.clone()).await {
            return relay(response, None);
        }
    }
    refuse(StatusCode::BAD_GATEWAY, "no replica answered")
}

fn prompt(chat: &Value) -> Option<String> {
    let mut prompt = String::new();
    for message in chat["messages"].as_array()? {
        prompt.push_str(message["role"].as_str()?);
        prompt.push('\n');
        prompt.push_str(message["content"].as_str()?);
        prompt.push('\0');
    }
    Some(prompt)
}

async fn chat(State(pool): State<Arc<Pool>>, headers: HeaderMap, request: Request) -> Response {
    let tenant = headers.get(TENANT).and_then(|name| name.to_str().ok());
    let Some(tenant) = tenant.filter(|name| !name.is_empty()) else {
        return refuse(StatusCode::BAD_REQUEST, "whose request is this?");
    };
    let Ok(body) = to_bytes(request.into_body(), MAX_BODY).await else {
        return refuse(StatusCode::BAD_REQUEST, "unreadable or too large");
    };
    let Ok(mut chat) = serde_json::from_slice::<Value>(&body) else {
        return refuse(StatusCode::BAD_REQUEST, "not JSON");
    };
    let Some(prompt) = prompt(&chat) else {
        return refuse(StatusCode::BAD_REQUEST, "no text messages");
    };
    let print = pool.printer.print(tenant, &prompt);
    let mut failed = Vec::new();
    while failed.len() < pool.origins.len() {
        let Some(place) = pool.fleet().place(&print, &failed) else {
            return refuse(StatusCode::SERVICE_UNAVAILABLE, "all slots are busy");
        };
        let seat = Seat {
            pool: pool.clone(),
            place,
            read: false,
        };
        chat["id_slot"] = json!(place.slot);
        chat["cache_prompt"] = json!(place.known > 0);
        let body = Bytes::from(chat.to_string());
        match pool.send(place.replica, "/v1/chat/completions", body).await {
            Some(response) => return relay(response, Some(seat)),
            None => {
                drop(seat);
                pool.fleet().forget(place.replica);
                failed.push(place.replica);
            }
        }
    }
    refuse(StatusCode::BAD_GATEWAY, "no replica answered")
}

fn relay(mut upstream: reqwest::Response, mut seat: Option<Seat>) -> Response {
    let status = upstream.status();
    let media = upstream.headers().get(header::CONTENT_TYPE).cloned();
    let place = seat.as_ref().map(|seat| seat.place);
    if status != StatusCode::OK {
        seat = None; // it read nothing
    }
    let body = Body::from_stream(stream! {
        loop {
            match upstream.chunk().await {
                Ok(Some(bytes)) => {
                    if let Some(seat) = &mut seat {
                        seat.answered();
                    }
                    yield Ok(bytes);
                }
                Ok(None) => break,
                Err(error) => {
                    if let Some(seat) = &seat {
                        seat.pool.fleet().forget(seat.place.replica);
                    }
                    yield Err(error);
                    break;
                }
            }
        }
    });
    let mut response = (status, body).into_response();
    if let Some(media) = media {
        response.headers_mut().insert(header::CONTENT_TYPE, media);
    }
    if let Some(place) = place {
        let headers = response.headers_mut();
        headers.insert("x-switchyard-replica", place.replica.into());
        headers.insert("x-switchyard-known", place.known.into());
    }
    response
}

async fn metrics(State(pool): State<Arc<Pool>>) -> Json<Value> {
    let busy = pool.fleet().busy();
    Json(json!({ "busy": busy }))
}
~~~

`Seat` is lesson 04's lease again: a value that owns the slot, moves into the response's body, and gives the slot back when it's dropped. It doesn't matter whether the answer ended, the replica died or the client left.

If a replica can't be reached, the router tries the next one. It's allowed to, because nothing has been sent to the client yet. Once an answer has begun, it never tries again: the client would get two beginnings.

<!-- edit: src/lib.rs -->
~~~rust
pub mod quota;
pub mod server;
~~~

Replace it with:

~~~rust
pub mod quota;
pub mod router;
pub mod server;
~~~

<!-- file: src/bin/router.rs -->
~~~rust
use std::{env, net::SocketAddr, time::Duration};

use switchyard_inference::{
    placement::Policy,
    router::{Pool, routes},
    server::serve,
};
use tokio::net::TcpListener;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let replicas = env::var("ROUTER_REPLICAS")?
        .split(',')
        .map(str::parse)
        .collect::<Result<Vec<SocketAddr>, _>>()?;
    let slots = env::var("ROUTER_SLOTS")?.parse()?;
    let policy = env::var("ROUTER_POLICY").unwrap_or_else(|_| "least-work".to_owned());
    let policy = Policy::named(&policy).ok_or("unknown ROUTER_POLICY")?;
    let listen: SocketAddr = env::var("ROUTER_LISTEN")
        .unwrap_or_else(|_| "127.0.0.1:8090".to_owned())
        .parse()?;
    if !listen.ip().is_loopback() {
        return Err("the router must listen on loopback".into());
    }
    let app = routes(Pool::new(&replicas, slots, policy)?);
    let listener = TcpListener::bind(listen).await?;
    eprintln!("listening on {}", listener.local_addr()?);
    serve(listener, app, Duration::from_secs(60)).await?;
    Ok(())
}
~~~

### Step 4: Say whose request it is

The gateway knows the tenant, because it checked the credential. Now it has to tell the router. Four small changes in `src/backend.rs`:

<!-- edit: src/backend.rs -->
~~~rust

use crate::protocol::Request;
~~~

Replace it with:

~~~rust

use crate::{protocol::Request, router::TENANT};
~~~

<!-- edit: src/backend.rs -->
~~~rust

    async fn post(&self, path: &str, body: Value, deadline: Instant) -> Result<Response, Failure> {
        let request = self
            .client
            .post(format!("{}{path}", self.origin))
            .json(&body);
        let response = timeout_at(deadline, request.send())
~~~

Replace it with:

~~~rust

    async fn post(
        &self,
        path: &str,
        tenant: Option<usize>,
        body: Value,
        deadline: Instant,
    ) -> Result<Response, Failure> {
        let mut request = self
            .client
            .post(format!("{}{path}", self.origin))
            .json(&body);
        if let Some(tenant) = tenant {
            request = request.header(TENANT, tenant);
        }
        let response = timeout_at(deadline, request.send())
~~~

<!-- edit: src/backend.rs -->
~~~rust
    ) -> Result<T, Failure> {
        let mut response = self.post(path, body, deadline).await?;
        let mut bytes = Vec::new();
~~~

Replace it with:

~~~rust
    ) -> Result<T, Failure> {
        let mut response = self.post(path, None, body, deadline).await?;
        let mut bytes = Vec::new();
~~~

<!-- edit: src/backend.rs -->
~~~rust

    pub async fn chat(&self, request: &Request, deadline: Instant) -> Result<Response, Failure> {
        let response = self
            .post("/v1/chat/completions", request.upstream(), deadline)
            .await?;
~~~

Replace it with:

~~~rust

    pub async fn chat(
        &self,
        tenant: usize,
        request: &Request,
        deadline: Instant,
    ) -> Result<Response, Failure> {
        let response = self
            .post(
                "/v1/chat/completions",
                Some(tenant),
                request.upstream(),
                deadline,
            )
            .await?;
~~~

And one in `src/gateway.rs`:

<!-- edit: src/gateway.rs -->
~~~rust
    }
    let upstream = gateway.backend.chat(&chat, deadline).await?;
    let idle = gateway.limits.idle;
~~~

Replace it with:

~~~rust
    }
    let upstream = gateway.backend.chat(tenant, &chat, deadline).await?;
    let idle = gateway.limits.idle;
~~~

Can a client send this header itself, and pose as somebody else? It can send it, but the gateway builds a new request for the model and copies no headers from the client. The router, however, believes whoever talks to it. That's why it only listens on loopback. Between two machines you'd need more, such as the [mutual TLS](../../../../2-core/08-shipping-safely/lessons/03-issue-certificates-and-require-mtls.md) from Core 08.

### Step 5: Test it without a model

The replicas in this test are a few lines of Axum that write down what they're asked:

<!-- file: tests/router.rs -->
~~~rust
use std::{
    convert::Infallible,
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::Duration,
};

use async_stream::stream;
use axum::{
    Json, Router,
    body::{Body, Bytes},
    extract::State,
    http::header,
    response::{IntoResponse, Response},
    routing::post,
};
use reqwest::{Client, StatusCode};
use serde_json::{Value, json};
use switchyard_inference::{
    gateway::{Gateway, Limits, routes as gateway_routes},
    placement::Policy,
    router::{Pool, routes},
};
use tokio::{net::TcpListener, sync::Notify, time::timeout};

const A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

/// A model that writes down what it was asked.
#[derive(Default)]
struct Model {
    asked: Mutex<Vec<(String, Value)>>,
    resume: Notify,
}

impl Model {
    fn last(&self) -> (String, Value) {
        self.asked.lock().unwrap().last().unwrap().clone()
    }

    fn count(&self) -> usize {
        self.asked.lock().unwrap().len()
    }
}

async fn generate(
    State(model): State<Arc<Model>>,
    headers: header::HeaderMap,
    Json(asked): Json<Value>,
) -> Response {
    let hold = asked["messages"][0]["content"]
        .as_str()
        .unwrap()
        .starts_with("hold");
    let tenant = headers.get("x-switchyard-tenant");
    let tenant = tenant.map_or("", |name| name.to_str().unwrap()).to_owned();
    model.asked.lock().unwrap().push((tenant, asked));
    let body = Body::from_stream(stream! {
        if hold {
            model.resume.notified().await;
        }
        yield Ok::<_, Infallible>(Bytes::from_static(concat!(
            "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\n",
            "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":1}}\n\n",
            "data: [DONE]\n\n",
        ).as_bytes()));
    });
    ([(header::CONTENT_TYPE, "text/event-stream")], body).into_response()
}

async fn start(app: Router) -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    address
}

async fn model() -> (Arc<Model>, SocketAddr) {
    let model = Arc::new(Model::default());
    let app = Router::new()
        .route(
            "/apply-template",
            post(async || Json(json!({"prompt": "x"}))),
        )
        .route(
            "/tokenize",
            post(async || Json(json!({"tokens": [1, 2, 3]}))),
        )
        .route("/v1/chat/completions", post(generate))
        .with_state(model.clone());
    (model, start(app).await)
}

/// An address where nobody listens.
async fn nobody() -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    listener.local_addr().unwrap()
}

async fn router(replicas: &[SocketAddr], slots: usize) -> SocketAddr {
    start(routes(
        Pool::new(replicas, slots, Policy::LeastWork).unwrap(),
    ))
    .await
}

fn ask(to: SocketAddr, tenant: &str, text: &str) -> reqwest::RequestBuilder {
    Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap()
        .post(format!("http://{to}/v1/chat/completions"))
        .header("x-switchyard-tenant", tenant)
        .json(&json!({
            "messages": [{"role": "user", "content": text}],
            "max_tokens": 4,
            "stream": true,
        }))
}

async fn answer(request: reqwest::RequestBuilder) -> String {
    let response = request.send().await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    response.text().await.unwrap()
}

#[tokio::test]
async fn only_the_same_tenant_may_reuse_a_prompt() {
    let (model, address) = model().await;
    let router = router(&[address], 1).await;
    let text = "the bridge code is in this runbook. ".repeat(40);
    for (tenant, reuse) in [("hooli", false), ("hooli", true), ("acme", false)] {
        assert!(
            answer(ask(router, tenant, &text))
                .await
                .ends_with("[DONE]\n\n")
        );
        let (_, asked) = model.last();
        assert_eq!(asked["id_slot"], 0);
        assert_eq!(
            asked["cache_prompt"], reuse,
            "reused another tenant's prompt"
        );
    }
}

#[tokio::test]
async fn a_dead_replica_is_passed_over() {
    let (model, address) = model().await;
    let router_of_two = router(&[nobody().await, address], 1).await;
    for _ in 0..3 {
        answer(ask(router_of_two, "acme", "hello")).await;
    }
    assert_eq!(model.count(), 3);
    let nowhere = router(&[nobody().await, nobody().await], 1).await;
    let response = ask(nowhere, "acme", "hello").send().await.unwrap();
    assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
}

#[tokio::test]
async fn a_slot_is_free_again_when_its_client_leaves() {
    let (model, address) = model().await;
    let router = router(&[address], 1).await;
    let held = ask(router, "acme", "hold on").send().await.unwrap();
    let refused = ask(router, "acme", "hello").send().await.unwrap();
    assert_eq!(refused.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(refused.headers()["retry-after"], "1");
    drop(held);
    let wait = async {
        while ask(router, "acme", "hello").send().await.unwrap().status() != StatusCode::OK {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    };
    timeout(Duration::from_secs(3), wait)
        .await
        .expect("the slot stayed taken");
    model.resume.notify_waiters();
}

#[tokio::test]
async fn the_gateway_says_whose_request_it_is() {
    let (router, address) = model().await; // It notes down the header, too.
    let gateway = Gateway::new(address, [A, B], Limits::default()).unwrap();
    let gateway = start(gateway_routes(gateway)).await;
    for (credential, tenant) in [(A, "0"), (B, "1")] {
        // This client claims to be somebody else.
        let answer = answer(ask(gateway, "hooli", "hello").bearer_auth(credential)).await;
        assert!(answer.ends_with("[DONE]\n\n"), "{answer}");
        assert_eq!(
            router.last().0,
            tenant,
            "the gateway named the wrong tenant"
        );
    }
}

#[tokio::test]
async fn a_request_without_a_tenant_is_refused() {
    let (model, address) = model().await;
    let router = router(&[address], 1).await;
    let response = ask(router, "", "hello").send().await.unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert_eq!(model.count(), 0);
}
~~~

~~~bash
cargo test --test placement --test router
~~~

<!-- run: cargo test --locked --test router -->

~~~text
test a_dead_replica_is_passed_over ... ok
test a_prompt_is_known_as_far_as_it_agrees ... ok
test a_prompt_that_was_never_read_is_not_remembered ... ok
test a_queue_can_cost_more_than_a_prefix_saves ... ok
test a_request_without_a_tenant_is_refused ... ok
test a_slot_is_free_again_when_its_client_leaves ... ok
test an_empty_slot_is_better_than_someone_elses_document ... ok
test only_the_same_tenant_may_reuse_a_prompt ... ok
test round_robin_forgets_what_prefix_finds ... ok
test the_gateway_says_whose_request_it_is ... ok
~~~

### Step 6: Two real replicas

You need Docker, the llama.cpp image and the 0.5B model from [Serving and scaling models](../../02-serving-and-scaling-models/lessons/02-a-real-model-and-honest-streaming-measurements.md), and about 1 GB of free memory. Each replica gets half of your processors, so that they don't slow each other down.

<!-- file: lab/replicas.sh -->
~~~bash
#!/usr/bin/env bash
# Two copies of the model, each on half of the processors.
#
#   replicas.sh start MODEL.gguf | stop
set -euo pipefail
image=sha256:e67d88af487390098c76d7982b1761484339fa147b7e41d3c64ae1318759f78b
if [[ $1 == stop ]]; then docker rm -f switchyard-model-0 switchyard-model-1; exit; fi
model=$(realpath "$2")
half=$(($(nproc) / 2))
for i in 0 1; do
    docker run --rm -d --name "switchyard-model-$i" -p "127.0.0.1:1810$i:8080" \
        --cpuset-cpus "$((i * half))-$(((i + 1) * half - 1))" \
        --mount "type=bind,source=$model,target=/model.gguf,readonly" "$image" \
        -m /model.gguf --alias switchyard -c 16384 --parallel 4 --cache-ram 0 \
        -t "$((half > 4 ? 4 : half))" --host 0.0.0.0 --port 8080 >/dev/null
done
for i in 0 1; do
    timeout 60 bash -c "until curl -sf 127.0.0.1:1810$i/health >/dev/null; do sleep 0.3; done"
done
echo "two replicas with four slots each: 127.0.0.1:18100 and 127.0.0.1:18101"
~~~

`--cache-ram 0` turns off a second memory. By default, llama.cpp copies old prompts from its slots into main memory, and can load them into *any* slot. The router doesn't know about those copies, and they don't know about tenants.

<!-- file: lab/routing.py -->
~~~python
"""Send the same requests through the router under each policy, to two real models.

    python3 lab/routing.py [--rounds N] [POLICY ...]

Three tenants ask about two long documents each, three requests at a time.
"""

import argparse
import json
import os
import random
import select
import statistics
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor
from urllib.request import Request, urlopen

REPLICAS = "127.0.0.1:18100,127.0.0.1:18101"
POLICIES = ["round-robin", "least-busy", "prefix", "least-work"]
WORDS = """the shift engineer checks each valve label against the paper log and writes every
reading before moving to the next station on the east line""".split()


def document(name, words=300):
    pick = random.Random(name)
    return f"{name}: " + " ".join(pick.choice(WORDS) for _ in range(words))


def requests(seed, count=36):
    pick = random.Random(seed)
    for i in range(count):
        tenant = pick.choice(["acme", "hooli", "initech"])
        paper = document(f"{tenant} manual {pick.choice([1, 2])}")
        yield tenant, paper, f"Question {i}: what comes next?"


def ask(url, tenant, system, question, words=16):
    messages = [{"role": "system", "content": system}, {"role": "user", "content": question}]
    body = {"messages": messages, "max_tokens": words, "stream": True, "temperature": 0}
    headers = {"Content-Type": "application/json", "X-Switchyard-Tenant": tenant}
    started, first = time.monotonic(), None
    with urlopen(Request(url, json.dumps(body).encode(), headers), timeout=60) as reply:
        for line in reply:
            if not line.startswith(b"data: {"):
                continue
            event = json.loads(line[6:])
            if first is None and event["choices"] and event["choices"][0]["delta"].get("content"):
                first = time.monotonic() - started
            timings = event.get("timings")
    return {"first": first, "read": timings["prompt_n"], "cached": timings["cache_n"]}


class Router:
    """The router under one policy, on a port of its own."""

    def __init__(self, policy):
        env = dict(os.environ, ROUTER_REPLICAS=REPLICAS, ROUTER_SLOTS="4", ROUTER_POLICY=policy,
                   ROUTER_LISTEN="127.0.0.1:0")
        self.process = subprocess.Popen(["target/release/router"], env=env,
                                        stderr=subprocess.PIPE, text=True)

    def __enter__(self):
        if not select.select([self.process.stderr], [], [], 8)[0]:
            raise RuntimeError("the router didn't start")
        address = self.process.stderr.readline().strip().removeprefix("listening on ")
        return f"http://{address}/v1/chat/completions"

    def __exit__(self, *_):
        self.process.terminate()
        self.process.wait()


def run(policy, seed):
    with Router(policy) as url, ThreadPoolExecutor(3) as pool:
        started = time.monotonic()
        rows = list(pool.map(lambda job: ask(url, *job), requests(seed)))
        return rows, time.monotonic() - started


def main():
    args = argparse.ArgumentParser()
    args.add_argument("policies", nargs="*", default=POLICIES)
    args.add_argument("--rounds", type=int, default=1)
    args = args.parse_args()
    results = {policy: ([], []) for policy in args.policies}
    for seed in range(args.rounds):
        # Every second round runs backwards, so that no policy always goes first.
        for policy in args.policies[:: -1 if seed % 2 else 1]:
            rows, took = run(policy, seed)
            results[policy][0].extend(rows)
            results[policy][1].append(took)
    print("               tokens read   first token p50    mean     p95     took")
    for policy, (rows, took) in results.items():
        read = sum(row["read"] for row in rows)
        share = read / (read + sum(row["cached"] for row in rows))
        first = sorted(row["first"] for row in rows)
        print(f"  {policy:12} {read:6} {share:4.0%} {statistics.median(first):13.1f} s"
              f" {statistics.mean(first):5.1f} s {first[len(first) * 95 // 100]:5.1f} s {statistics.mean(took):6.0f} s")


if __name__ == "__main__":
    main()
~~~

~~~bash
chmod +x lab/replicas.sh
lab/replicas.sh start path/to/qwen2.5-0.5b-instruct-q4_k_m.gguf
cargo build --release --bins
python3 lab/routing.py
~~~

<!-- run: chmod +x lab/replicas.sh && bash -n lab/replicas.sh && python3 -m py_compile lab/routing.py && rm -rf lab/__pycache__ -->

One round takes about two and a half minutes. This is the reference with `--rounds 3`, so 108 requests for each policy:

~~~text
               tokens read   first token p50    mean     p95     took
  round-robin   20865  59%           2.8 s   2.3 s   6.2 s     45 s
  least-busy    19281  54%           3.1 s   2.1 s   6.4 s     38 s
  prefix        14525  41%           0.4 s   1.8 s   5.6 s     34 s
  least-work    15163  43%           0.3 s   1.7 s   6.2 s     31 s
~~~

What this shows, and what it doesn't:

- **Knowing where the memory is pays.** The usual wait falls from about 3 seconds to 0.3 or 0.4, and the same work is done in 31 to 34 seconds instead of 38 to 45.
- **`prefix` and `least-work` are too close to call.** The simulation expected shorter long waits with `least-work`, and these numbers don't show that. They're dominated by the point below, and two replicas leave little room to choose. The simulation's clearest case was eight replicas, and nobody has measured that here.
- **The slow end hardly moves.** Each round starts with empty slots, and six manuals have to be read once, whatever the policy. No router saves the first reading.

Now the whole chain. Start the router, and point the gateway at it (the credentials are from the [manual run](../gate/README.md#run-the-cli-manually)):

~~~bash
ROUTER_REPLICAS=127.0.0.1:18100,127.0.0.1:18101 ROUTER_SLOTS=4 target/release/router &
. ./gateway.env
GATEWAY_MODEL_ADDR=127.0.0.1:8090 target/release/switchyard-inference &
~~~

Tenant A asked the same question about a manual twice, then tenant B did the same. Then the reference stopped one replica with `docker rm -f switchyard-model-0`, and A asked four more times:

~~~text
200 after 2.564569 s
200 after 0.305279 s
200 after 2.705721 s
200 after 0.270972 s
200 after 2.230322 s
200 after 0.264960 s
200 after 0.255837 s
200 after 0.241686 s
~~~

B's first question took as long as A's first, although A had just asked the same thing. After the replica was gone, A's next question had to be read once more, on the other one. Nobody saw an error.

Stop everything with `kill %1 %2` when you've finished "Break it", and the replicas with `lab/replicas.sh stop`.

## Break it

**Let evicting be free.** Remove ` + replica.lost(slot, known)` from the price, and run the simulation again. This is the last line of each table, first with it, then without:

| Fleet | Read | First token, 95% |
|---|---|---|
| 2 replicas, 6 documents | 31% → 44% | 2.5 s → 3.4 s |
| 8 replicas, 24 documents | 48% → 68% | 2.8 s → 3.8 s |

Without it, each request only looks after itself. To save a short wait, it takes a slot from somebody else's manual. That manual has to be read again, which makes another queue, which sends the next request to the wrong place. The reference made exactly this mistake first, and found it because the real servers read *more* than with round robin.

**Let tenants share.** Put the line back. Then take out `tenant.hash(&mut hasher);`, so that a prompt has the same numbers for everybody, and ask as two tenants:

<!-- file: lab/probe.py -->
~~~python
"""Can one tenant tell what another one has just asked?"""

from routing import Router, ask, document

with Router("least-work") as url:
    manual = document("the bridge code")
    for tenant in ("hooli", "hooli", "acme"):
        row = ask(url, tenant, manual, "What does it say?")
        print(f"{tenant:6} read {row['read']:3} tokens, reused {row['cached']:3},"
              f" first token after {row['first']:.2f} s")
~~~

~~~bash
cargo build --release --bins && python3 lab/probe.py
~~~

~~~text
hooli  read 322 tokens, reused   0, first token after 2.19 s
hooli  read   1 tokens, reused 321, first token after 0.04 s
acme   read   1 tokens, reused 321, first token after 0.04 s
~~~

Acme has never sent this manual. The first token after 0.04 s instead of 2.19 tells them that somebody has, just now. They didn't need the counters for that, only a clock. With enough guesses, they can find out what others are asking. [Securing the AI layer](../../04-securing-the-ai-layer/lessons/09-leaks-between-tenants.md) attacks its own gateway like this.

Put the line back, build again, and Acme waits like everybody else:

~~~text
hooli  read 322 tokens, reused   0, first token after 2.28 s
hooli  read   1 tokens, reused 321, first token after 0.04 s
acme   read 322 tokens, reused   0, first token after 2.26 s
~~~

That's the price of keeping tenants apart: a manual that every tenant uses is read once for each of them.

## Check it

~~~bash
bash "$blueprint/3-tracks/ai-infrastructure/03-rust-inference-gateway/gate/router.sh" "$PWD"
~~~

<!-- run: bash "$BLUEPRINT_ROOT/3-tracks/ai-infrastructure/03-rust-inference-gateway/gate/router.sh" "$PWD" -->

It needs no model. It runs the tests and the simulation, and then breaks five decisions, one at a time:

~~~text
negative control: tenants share a fingerprint -> found another tenant's prompt
negative control: evicting is free -> threw out a document to save a short wait
negative control: a queue is free -> queued behind a prefix
negative control: an unread prompt is remembered -> remembered a prompt that wasn't read
negative control: the first tenant pays for everybody -> the gateway named the wrong tenant
router gate: pass
~~~

`gate/run.sh` from lesson 07 must still pass, too.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `reused` stays 0 in `lab/probe.py`, even for the second question | `id_slot` isn't sent, or `ROUTER_SLOTS` is larger than the server's `--parallel` |
| `all slots are busy` after a few requests | A `Seat` is kept somewhere. It must move into the body's stream |
| `attempt to subtract with overflow` in `read` | `read` was called twice for one place. `Seat::answered` must remember that it did |
| Every request takes the full time | `cache_prompt` is still `false`: the gateway sends that, and the router has to overwrite it |
| The gateway gives up with `model stream deadline` | Its idle limit is 4 seconds, and a prompt that has to queue behind another one can take longer. Ask one at a time, or use shorter prompts |

## Explain it

- Why does a replica that remembers your prompt sometimes answer later than one that doesn't?
- The router's picture says a slot holds a manual, but the server has forgotten it. What does the user notice?
- Why does the price include what a slot forgets, although the request that pays it gains nothing?
- What would have to change in `Slot` for a server that keeps blocks of many prompts, like vLLM?

**Read.** The [llama.cpp server's documentation](https://github.com/ggml-org/llama.cpp/tree/master/tools/server) for `id_slot` and `cache_prompt`, and Zheng and others, [*SGLang: Efficient Execution of Structured Language Model Programs*](https://arxiv.org/abs/2312.07104), section 3, on finding shared prefixes and choosing the order of requests by them. The [system design for an LLM gateway](../../../../system-design/ai-infrastructure/llm-inference-gateway.md) puts this router into a larger picture.

Next: [Securing the AI layer](../../04-securing-the-ai-layer/README.md).
