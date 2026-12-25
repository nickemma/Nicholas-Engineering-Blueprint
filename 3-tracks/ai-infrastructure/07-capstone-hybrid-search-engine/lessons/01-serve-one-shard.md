# 01 Serve one shard

> Hybrid search engine capstone · Week 1 · Time: ~5 h · Builds on: AI 03 lesson 04, AI 06 lesson 09

## The problem

Your store is a library. One program can open it, on one machine. Before you can spread the corpus over several, each part needs a door: something other processes can send a question to.

Putting HTTP in front of a function is easy. The hard part is what happens when questions arrive faster than they can be answered. A search is pure computation. Two hundred at once on four cores don't finish sooner, they all finish late, and most of the answers go to callers who have given up.

## The mental model

~~~text
 request ─▶ room in line? ──no──▶ 503, at once
                │ yes
                ▼
          wait for a turn ──time's up──▶ 504, and leave the line
                │
                ▼
          search on its own thread ─▶ answer
          (counts until it ends, even if the caller has gone)
~~~

| Term | Meaning here |
|---|---|
| **Admission** | Deciding at the door whether a request may come in |
| **Budget** | How many milliseconds the caller will still wait. It's sent with the request |
| **Candidates** | A shard's best 100 posts by meaning and its best 100 by words, not yet combined |
| **Drain** | Stop taking new requests, finish the ones you have, then exit |

## The pattern

**Refuse early, and never do work nobody is waiting for.** A refusal in one millisecond lets the caller try the other copy. A timeout after a second has already used up its patience, and your processor.

## Build it

### Step 1: Work out how long the line may be

A shard runs 4 searches at once, and each takes about 3.6 ms when 4 run together. Suppose 32 more may wait in line.

1. How many searches a second can it do at most?
2. How long does the last one in a full line wait before it's answered?
3. What changes if you allow 1,000 to wait?

<details>
<summary>Answer</summary>

1. 4 ÷ 0.0036 ≈ **1,100 a second**.
2. With 36 admitted, 4 at a time, that's 9 rounds of 3.6 ms, so about **33 ms**.
3. The rate stays at 1,100. The last one now waits nearly a second. **A longer line adds waiting, never speed.**

</details>

### Step 2: Return the two lists

`Store::search` combines meaning and words before it answers. A shard mustn't do that, and lesson 02 measures why. So split it: `candidates` returns both lists, and `search` fuses them as before. In `vsearch/src/store.rs`:

<!-- edit: vsearch/src/store.rs -->
~~~rust

    fn part(&self, tenant: &str) -> Option<&Part> {
~~~

Replace it with:

~~~rust

    /// Swap a hit's row number for the post's own id.
    fn named(&self, hit: Hit) -> (Hit, &Row) {
        let row = &self.rows[hit.id as usize];
        (Hit { id: row.id, ..hit }, row)
    }

    fn part(&self, tenant: &str) -> Option<&Part> {
~~~

<!-- edit: vsearch/src/store.rs -->
~~~rust

#[derive(Clone, Debug, PartialEq)]
pub struct Answer {
~~~

Replace it with:

~~~rust

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Answer {
~~~

<!-- edit: vsearch/src/store.rs -->
~~~rust
    pub score: f32,
}
~~~

Replace it with:

~~~rust
    pub score: f32,
}

/// The best posts by each kind of search, before they're combined.
#[derive(Debug, Serialize)]
pub struct Candidates {
    pub meaning: Vec<Answer>,
    pub words: Vec<Answer>,
}
~~~

<!-- edit: vsearch/src/store.rs -->
~~~rust
    ) -> io::Result<Vec<Answer>> {
        self.check(vector)?;
        let state = self.look();
        let parts = || {
            state
                .segments
                .iter()
                .filter_map(|s| Some((s, s.part(tenant)?)))
        };
~~~

Replace it with:

~~~rust
    ) -> io::Result<Vec<Answer>> {
        let found = self.candidates(tenant, text, Some(vector), memory)?;
        let hits = |list: &[Answer]| -> Vec<Hit> {
            let hit = |a: &Answer| Hit {
                id: a.id,
                score: a.score,
            };
            list.iter().map(hit).collect()
        };
        let best = fuse(&[&hits(&found.meaning), &hits(&found.words)], k);
        let titles: HashMap<u32, String> = found
            .meaning
            .into_iter()
            .chain(found.words)
            .map(|answer| (answer.id, answer.title))
            .collect();
        let named = best.into_iter().map(|hit| Answer {
            id: hit.id,
            title: titles[&hit.id].clone(),
            score: hit.score,
        });
        Ok(named.collect())
    }

    /// One tenant's best posts by meaning, and its best by words. Without a vector
    /// there's no search by meaning.
    pub fn candidates(
        &self,
        tenant: &str,
        text: &str,
        vector: Option<&[f32]>,
        memory: &mut Memory,
    ) -> io::Result<Candidates> {
        if let Some(vector) = vector {
            self.check(vector)?;
        }
        let state = self.look();
        let parts = || {
            let all = state.segments.iter();
            all.filter_map(|s| Some((s, s.part(tenant)?)))
        };
~~~

<!-- edit: vsearch/src/store.rs -->
~~~rust
        for (segment, part) in parts() {
            let named = |hit: Hit, row: u32| Hit {
                id: segment.rows[row as usize].id,
                ..hit
            };
            let query = Full {
                vectors: &segment.vectors,
                query: vector,
            };
            let near = filter::search(
                &segment.graph,
                &query,
                CANDIDATES,
                CANDIDATES,
                &part.allowed,
                &mut memory.scratch,
            );
            meaning.extend(near.into_iter().map(|hit| named(hit, hit.id)));
            let live = |post| part.allowed.contains(part.allowed.nth(post));
~~~

Replace it with:

~~~rust
        for (segment, part) in parts() {
            if let Some(vector) = vector {
                let query = Full {
                    vectors: &segment.vectors,
                    query: vector,
                };
                let near = filter::search(
                    &segment.graph,
                    &query,
                    CANDIDATES,
                    CANDIDATES,
                    &part.allowed,
                    &mut memory.scratch,
                );
                meaning.extend(near.into_iter().map(|hit| segment.named(hit)));
            }
            let live = |post| part.allowed.contains(part.allowed.nth(post));
~~~

<!-- edit: vsearch/src/store.rs -->
~~~rust
                .search_with(&stats, CANDIDATES, &live, &mut memory.tally);
            words.extend(
                found
                    .into_iter()
                    .map(|hit| named(hit, part.allowed.nth(hit.id))),
            );
        }
        for list in [&mut meaning, &mut words] {
            list.sort();
            list.truncate(CANDIDATES);
        }
        let answers = fuse(&[&meaning, &words], k).into_iter().map(|hit| {
            let (number, row) = state.places[&hit.id];
            let segment = state.segments.iter().find(|s| s.number == number).unwrap();
            Answer {
                id: hit.id,
                title: segment.rows[row as usize].title.clone(),
                score: hit.score,
            }
        });
        Ok(answers.collect())
    }
~~~

Replace it with:

~~~rust
                .search_with(&stats, CANDIDATES, &live, &mut memory.tally);
            words.extend(found.into_iter().map(|hit| {
                segment.named(Hit {
                    id: part.allowed.nth(hit.id),
                    ..hit
                })
            }));
        }
        let best = |mut list: Vec<(Hit, &Row)>| -> Vec<Answer> {
            list.sort_by_key(|(hit, _)| *hit);
            list.truncate(CANDIDATES);
            let answer = |(hit, row): (Hit, &Row)| Answer {
                id: hit.id,
                title: row.title.clone(),
                score: hit.score,
            };
            list.into_iter().map(answer).collect()
        };
        Ok(Candidates {
            meaning: best(meaning),
            words: best(words),
        })
    }
~~~

`vector` is now optional. When nothing can turn a question into a vector, a search by words alone is still worth having.

~~~bash
cargo test --locked --release --manifest-path vsearch/Cargo.toml --lib store
~~~

<!-- run: cargo test --locked --release --manifest-path vsearch/Cargo.toml --lib store -->

### Step 3: Write the server

The server gets its own crate, so `vsearch` stays a library with two small dependencies. Create `shard/Cargo.toml`:

<!-- file: shard/Cargo.toml -->
~~~toml
[package]
name = "shard"
version = "0.1.0"
edition = "2024"
rust-version = "1.89"

[[bin]]
name = "vsd"
path = "src/main.rs"

[dependencies]
axum = { version = "0.8.9", default-features = false, features = ["http1", "json", "tokio"] }
serde = { version = "1", features = ["derive"] }
serde_json = "1"
tokio = { version = "1.50", features = ["macros", "net", "rt-multi-thread", "signal", "sync", "time"] }
vsearch = { path = "../vsearch" }

[dev-dependencies]
tower = { version = "0.5", features = ["util"] }
~~~

<details>
<summary>Create <code>shard/Cargo.lock</code>, so you build with the versions this was tested with</summary>

<!-- file: shard/Cargo.lock -->
~~~toml
# This file is automatically @generated by Cargo.
# It is not intended for manual editing.
version = 4

[[package]]
name = "atomic-waker"
version = "1.1.2"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "1505bd5d3d116872e7271a6d4e16d81d0c8570876c8de68093a09ac269d8aac0"

[[package]]
name = "axum"
version = "0.8.9"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "31b698c5f9a010f6573133b09e0de5408834d0c82f8d7475a89fc1867a71cd90"
dependencies = [
 "axum-core",
 "bytes",
 "futures-util",
 "http",
 "http-body",
 "http-body-util",
 "hyper",
 "hyper-util",
 "itoa",
 "matchit",
 "memchr",
 "mime",
 "percent-encoding",
 "pin-project-lite",
 "serde_core",
 "serde_json",
 "serde_path_to_error",
 "sync_wrapper",
 "tokio",
 "tower",
 "tower-layer",
 "tower-service",
]

[[package]]
name = "axum-core"
version = "0.5.6"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "08c78f31d7b1291f7ee735c1c6780ccde7785daae9a9206026862dab7d8792d1"
dependencies = [
 "bytes",
 "futures-core",
 "http",
 "http-body",
 "http-body-util",
 "mime",
 "pin-project-lite",
 "sync_wrapper",
 "tower-layer",
 "tower-service",
]

[[package]]
name = "bytes"
version = "1.12.2"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "776dfebd015e2d8732c684a2c71003674ccb49457b539b9e82151ba38e96dd7c"

[[package]]
name = "errno"
version = "0.3.15"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "e35d6e78f4cebb90e51d543db8fe41528851d6deeef6ef21ebd4bfdc1e784776"
dependencies = [
 "libc",
 "windows-sys",
]

[[package]]
name = "futures-core"
version = "0.3.34"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "92d699e522242e69e3003b94ecc1f960f3a5e015aa7c5d7486e65ad01dd94f5e"

[[package]]
name = "futures-task"
version = "0.3.34"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "cd417de3d1d015fc3bfd2b1ea46dfc7bab72ef86f1cc7cc9c78e728b34a6d1fd"

[[package]]
name = "futures-util"
version = "0.3.34"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "0d50a92467f8ba5dd6e3ee5d4bd04d73ab2e4e1c44474a0674821dfce14b79bc"
dependencies = [
 "futures-core",
 "futures-task",
 "pin-project-lite",
 "slab",
]

[[package]]
name = "http"
version = "1.6.0"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "a07dc2d082802d1782faa5b3c8ac252f3a4fc89f51e76c3f37dc2d1a5b857c05"
dependencies = [
 "bytes",
 "itoa",
]

[[package]]
name = "http-body"
version = "1.1.0"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "ca2a8f2913ee65f60facd6a5905613afaa448497a0230cc41ce022d93290bc2c"
dependencies = [
 "bytes",
 "http",
]

[[package]]
name = "http-body-util"
version = "0.1.5"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "23169fe34a5fbcdd3f3862e78fb9b6fccd5f02a6dc6f732547005d45631ce71c"
dependencies = [
 "bytes",
 "futures-core",
 "http",
 "http-body",
 "pin-project-lite",
]

[[package]]
name = "httparse"
version = "1.10.1"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "6dbf3de79e51f3d586ab4cb9d5c3e2c14aa28ed23d180cf89b4df0454a69cc87"

[[package]]
name = "httpdate"
version = "1.0.4"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "62d75c6c4b2ce8385bdbe2bd2355b3df6a50f75d42b18d460d05c6e094c025b3"

[[package]]
name = "hyper"
version = "1.13.1"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "0b4103e2402359816f712c8d94e2258d6a1af36030e67bdec27448b22526eb0c"
dependencies = [
 "atomic-waker",
 "bytes",
 "futures-core",
 "http",
 "http-body",
 "httparse",
 "httpdate",
 "itoa",
 "pin-project-lite",
 "smallvec",
 "tokio",
]

[[package]]
name = "hyper-util"
version = "0.1.22"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "94af64f0498600fb68aac31ebe9a148489f3f12b989fc22072be2b82368e268a"
dependencies = [
 "bytes",
 "http",
 "http-body",
 "hyper",
 "pin-project-lite",
 "tokio",
 "tower-service",
]

[[package]]
name = "itoa"
version = "1.0.19"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "3bd1574e617a9a6c1f8f8181bd7e841e1f20e4277607ef28945765188d6284d4"

[[package]]
name = "libc"
version = "0.2.192"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "8cccbe505377e09edd634cc071be482879f2a2c6e8503a71693da34dba924308"

[[package]]
name = "matchit"
version = "0.8.4"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "47e1ffaa40ddd1f3ed91f717a33c8c0ee23fff369e3aa8772b9605cc1d22f4c3"

[[package]]
name = "memchr"
version = "2.8.4"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "4566d79b1fa17cb1520b5ec00f8d8865b2121b8e2e27a6ebbac504f45d86eb36"

[[package]]
name = "mime"
version = "0.3.18"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "d5848f5a9e8117cf94f2f90faac24a87ff81600ff8628c1e3deaab572e76bfa1"

[[package]]
name = "mio"
version = "1.2.6"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "2cdc282e00476816b4c0672d24e3cbf09caf9fef4916d8910fd9ffcefaebdc0b"
dependencies = [
 "libc",
 "wasi",
 "windows-sys",
]

[[package]]
name = "percent-encoding"
version = "2.3.2"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "9b4f627cb1b25917193a259e49bdad08f671f8d9708acfd5fe0a8c1455d87220"

[[package]]
name = "pin-project-lite"
version = "0.2.19"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "f120c8d5021b34abd2f2ffd7ee96687cbcd6c54a3e68d86b6169f4a5cd480ffe"

[[package]]
name = "proc-macro2"
version = "1.0.107"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "985e7ec9bb745e6ce6535b544d84d6cd6f7ad8bd711c398938ae983b91a766d9"
dependencies = [
 "unicode-ident",
]

[[package]]
name = "quote"
version = "1.0.47"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "1fbf4db142a473a8d80c26bbf18454ed458bf8d26c8219c331daecfdbd079001"
dependencies = [
 "proc-macro2",
]

[[package]]
name = "serde"
version = "1.0.230"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "8437a8b4601ee770ce0c773480d21c760ee62f8fd64acfa662c4ab70a984f7a9"
dependencies = [
 "serde_core",
 "serde_derive",
]

[[package]]
name = "serde_core"
version = "1.0.230"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "10d1b8f4d9b0d838d1d99669695e4f1624eee663c864b8082bf19e9ee97d9d28"
dependencies = [
 "serde_derive",
]

[[package]]
name = "serde_derive"
version = "1.0.230"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "b0ae7ca74a3d1f19b1f0505dd53c9be96d8f4b54175516764124da7422cfb85e"
dependencies = [
 "proc-macro2",
 "quote",
 "syn",
]

[[package]]
name = "serde_json"
version = "1.0.157"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "debc07d7854b58dfc9e9b75c1ed833dbc8fa7e5a1458fc0c7e33d217567eb9cc"
dependencies = [
 "itoa",
 "memchr",
 "serde",
 "serde_core",
 "zmij",
]

[[package]]
name = "serde_path_to_error"
version = "0.1.20"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "10a9ff822e371bb5403e391ecd83e182e0e77ba7f6fe0160b795797109d1b457"
dependencies = [
 "itoa",
 "serde",
 "serde_core",
]

[[package]]
name = "shard"
version = "0.1.0"
dependencies = [
 "axum",
 "serde",
 "serde_json",
 "tokio",
 "tower",
 "vsearch",
]

[[package]]
name = "signal-hook-registry"
version = "1.4.9"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "e8688983a5d291cd2220e0f2823aa7b29a2c221ae7066b5815408ea3a3808a34"
dependencies = [
 "errno",
 "libc",
]

[[package]]
name = "slab"
version = "0.4.12"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "0c790de23124f9ab44544d7ac05d60440adc586479ce501c1d6d7da3cd8c9cf5"

[[package]]
name = "smallvec"
version = "1.16.7"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "a45c9b37f353e2af7d6d19bee9af91fb0c46dec0cdf92fa014e882ee916cb56b"

[[package]]
name = "socket2"
version = "0.6.7"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "6c82ecb6d3ec0fdcb95f7888314ae961077031c05fb6977ed0f27dab5433f17b"
dependencies = [
 "libc",
 "windows-sys",
]

[[package]]
name = "syn"
version = "3.0.10"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "4ae9ccbea3a7b0b09443036490c8f34a8b1b760fd345e5c0dae0aac718faea79"
dependencies = [
 "proc-macro2",
 "quote",
 "unicode-ident",
]

[[package]]
name = "sync_wrapper"
version = "1.0.3"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "38e2e59f9899319b8392d162b49e5c1aa92bea310f46378de43eba6e47f5aebb"

[[package]]
name = "tokio"
version = "1.55.0"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "ecb21a858e7bdbe77dd1bc4a733743458aa1264d26f127ee7de297c57de2af1e"
dependencies = [
 "libc",
 "mio",
 "pin-project-lite",
 "signal-hook-registry",
 "socket2",
 "tokio-macros",
 "windows-link 0.101.0",
]

[[package]]
name = "tokio-macros"
version = "2.7.2"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "78773a2a397f451582ce068015985c33193cf6dea8b74d2a639fe457b2f07b0e"
dependencies = [
 "proc-macro2",
 "quote",
 "syn",
]

[[package]]
name = "tower"
version = "0.5.3"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "ebe5ef63511595f1344e2d5cfa636d973292adc0eec1f0ad45fae9f0851ab1d4"
dependencies = [
 "futures-core",
 "futures-util",
 "pin-project-lite",
 "sync_wrapper",
 "tokio",
 "tower-layer",
 "tower-service",
]

[[package]]
name = "tower-layer"
version = "0.3.3"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "121c2a6cda46980bb0fcd1647ffaf6cd3fc79a013de288782836f6df9c48780e"

[[package]]
name = "tower-service"
version = "0.3.3"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "8df9b6e13f2d32c91b9bd719c00d1958837bc7dec474d94952798cc8e69eeec3"

[[package]]
name = "unicode-ident"
version = "1.0.27"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "a2c754d6c33795a1c324727428e5a7dedb5b06195f9890bdbcba760d3e246563"

[[package]]
name = "vsearch"
version = "0.1.0"
dependencies = [
 "serde",
 "serde_json",
]

[[package]]
name = "wasi"
version = "0.11.1+wasi-snapshot-preview1"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "ccf3ec651a847eb01de73ccad15eb7d99f80485de043efb2f370cd654f4ea44b"

[[package]]
name = "windows-link"
version = "0.2.1"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "f0805222e57f7521d6a62e36fa9163bc891acd422f971defe97d64e70d0a4fe5"

[[package]]
name = "windows-link"
version = "0.101.0"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "f4e57b2aae53a240c62b65069a63eaf8d5fa747f5d0d8e670c5210a98847bce4"

[[package]]
name = "windows-sys"
version = "0.61.2"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "ae137229bcbd6cdf0f7b80a31df61766145077ddf49416a728b02cb3921ff3fc"
dependencies = [
 "windows-link 0.2.1",
]

[[package]]
name = "zmij"
version = "1.0.23"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "29666d0abbfad1e3dc4dcf6144730dd3a3ab225bbbdac83319345b1b44ccfc1b"
~~~

</details>

Create `shard/src/lib.rs`, starting with what a shard is and what callers can send it:

<!-- file: shard/src/lib.rs -->
~~~rust
//! One replica of one shard: an AI 06 store behind HTTP.
use std::{
    io,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, State},
    http::{HeaderMap, StatusCode},
    routing::{get, post},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::{sync::Semaphore, task, time::timeout_at};
use vsearch::{
    log::{Document, Record},
    store::{Candidates, Memory, Store},
};

/// How long the caller will still wait, in milliseconds.
pub const BUDGET: &str = "x-budget-ms";
const LONGEST: u64 = 10_000;

pub struct Shard {
    pub store: Arc<Store>,
    limit: usize,
    /// Searches running now.
    running: Arc<Semaphore>,
    /// Searches running or waiting to.
    admitted: Arc<Semaphore>,
    /// Working memory that no search is using.
    spare: Mutex<Vec<Memory>>,
}

type Failure = (StatusCode, String);
type Reply<T> = Result<Json<T>, Failure>;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Question {
    tenant: String,
    text: String,
    /// Left out when nothing could turn the text into one.
    vector: Option<Vec<f32>>,
}

/// One change, as a caller writes it: {"put": {...}} or {"delete": 7}.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Change {
    Put(Post),
    Delete(u32),
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Post {
    pub id: u32,
    pub tenant: String,
    pub title: String,
    pub body: String,
    pub vector: Vec<f32>,
}

impl From<Change> for Record {
    fn from(change: Change) -> Record {
        match change {
            Change::Delete(id) => Record::Delete(id),
            Change::Put(post) => Record::Put(Document {
                id: post.id,
                tenant: post.tenant,
                title: post.title,
                body: post.body,
                vector: post.vector,
            }),
        }
    }
}

impl Shard {
    /// Run at most `running` searches at once, with `waiting` more in line.
    pub fn new(store: Store, running: usize, waiting: usize) -> Arc<Shard> {
        Arc::new(Shard {
            store: Arc::new(store),
            limit: running,
            running: Arc::new(Semaphore::new(running)),
            admitted: Arc::new(Semaphore::new(running + waiting)),
            spare: Mutex::new(Vec::new()),
        })
    }

    /// Do a search's work on a thread of its own, once there's room and if there's
    /// still time.
    async fn run<T: Send + 'static>(
        self: &Arc<Shard>,
        budget: Duration,
        work: impl FnOnce(&mut Memory) -> T + Send + 'static,
    ) -> Result<T, Failure> {
        let deadline = Instant::now() + budget;
        // A line that only grows helps nobody: past this point, say no at once.
        let admitted = Arc::clone(&self.admitted)
            .try_acquire_owned()
            .map_err(|_| (StatusCode::SERVICE_UNAVAILABLE, "too busy".into()))?;
        let late = || (StatusCode::GATEWAY_TIMEOUT, "out of time".into());
        let running = timeout_at(deadline.into(), Arc::clone(&self.running).acquire_owned())
            .await
            .map_err(|_| late())?
            .expect("never closed");
        if Instant::now() >= deadline {
            return Err(late()); // the caller has gone: don't start
        }
        let shard = Arc::clone(self);
        let done = task::spawn_blocking(move || {
            // These belong to the work, not to the request. If the caller hangs up,
            // the work still runs to its end, and has to count until then.
            let _permits = (admitted, running);
            let mut memory = shard.spare.lock().unwrap().pop().unwrap_or_default();
            let result = work(&mut memory);
            shard.spare.lock().unwrap().push(memory);
            result
        });
        Ok(done.await.expect("a search doesn't panic"))
    }
}
~~~

Take `run` slowly, because everything in Step 1 is in it:

- **`admitted` is asked without waiting.** It has room for the searches running plus those in line. If it's full, the caller hears so at once.
- **`running` is waited for, up to the deadline.** Someone whose time runs out leaves the line, and their `admitted` permit goes with them.
- **The clock is checked again before starting.** The caller's budget may have run out in the line, and then the answer would go to nobody.
- **Both permits move into the thread that does the work.** AI 03 did the same with a streaming response. When a caller hangs up, axum drops the request, but a search that's running can't be stopped halfway. If the permits went with the request, impatient callers could start any number of searches.

`spawn_blocking` matters too. A search uses the processor for milliseconds without a pause. On one of tokio's own threads, it would hold up every other connection that thread looks after.

Now the routes:

<!-- append: shard/src/lib.rs -->
~~~rust
pub fn router(shard: Arc<Shard>) -> Router {
    Router::new()
        .route("/search", post(search))
        .route("/write", post(write))
        .route("/health", get(health))
        .layer(DefaultBodyLimit::max(8 << 20))
        .with_state(shard)
}

fn failure(error: io::Error) -> Failure {
    let status = match error.kind() {
        io::ErrorKind::InvalidInput => StatusCode::BAD_REQUEST,
        _ => StatusCode::INTERNAL_SERVER_ERROR,
    };
    (status, error.to_string())
}

async fn search(
    State(shard): State<Arc<Shard>>,
    headers: HeaderMap,
    Json(question): Json<Question>,
) -> Reply<Candidates> {
    let budget = headers
        .get(BUDGET)
        .and_then(|v| v.to_str().ok()?.parse().ok());
    let budget = Duration::from_millis(budget.unwrap_or(LONGEST).min(LONGEST));
    let store = Arc::clone(&shard.store);
    let found = shard.run(budget, move |memory| {
        let vector = question.vector.as_deref();
        store.candidates(&question.tenant, &question.text, vector, memory)
    });
    found.await?.map(Json).map_err(failure)
}

async fn write(State(shard): State<Arc<Shard>>, Json(changes): Json<Vec<Change>>) -> Reply<Value> {
    let count = changes.len();
    let records: Vec<Record> = changes.into_iter().map(Record::from).collect();
    task::spawn_blocking(move || shard.store.write(&records))
        .await
        .expect("a write doesn't panic")
        .map_err(failure)?;
    Ok(Json(json!({ "written": count })))
}

async fn health(State(shard): State<Arc<Shard>>) -> Json<Value> {
    Json(json!({
        "segments": shard.store.segments(),
        "searching": shard.limit - shard.running.available_permits(),
    }))
}
~~~

A bad vector is the caller's mistake, so it's a 400, and sending it again won't help. A full disk is ours, so it's a 500. The coordinator will treat them differently.

And the tests:

<!-- append: shard/src/lib.rs -->
~~~rust
#[cfg(test)]
mod tests {
    use std::{env, fs, path::PathBuf, process};

    use axum::{
        body::{Body, to_bytes},
        http::Request,
    };
    use tower::ServiceExt;

    use super::*;

    struct Temporary(PathBuf);

    impl Drop for Temporary {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn shard(name: &str, running: usize, waiting: usize) -> (Arc<Shard>, Temporary) {
        let dir = env::temp_dir().join(format!("shard-{}-{name}", process::id()));
        let _ = fs::remove_dir_all(&dir);
        let store = Store::open(&dir, 2, 100).unwrap();
        (Shard::new(store, running, waiting), Temporary(dir))
    }

    async fn call(shard: &Arc<Shard>, path: &str, budget: u64, body: Value) -> (u16, String) {
        let request = Request::post(path)
            .header("content-type", "application/json")
            .header(BUDGET, budget)
            .body(Body::from(body.to_string()))
            .unwrap();
        let response = router(Arc::clone(shard)).oneshot(request).await.unwrap();
        let status = response.status().as_u16();
        let body = to_bytes(response.into_body(), 1 << 20).await.unwrap();
        (status, String::from_utf8(body.to_vec()).unwrap())
    }

    fn put(id: u32, title: &str, vector: [f32; 2]) -> Value {
        json!({ "put": {
            "id": id, "tenant": "ada", "title": title, "body": "", "vector": vector,
        }})
    }

    #[tokio::test]
    async fn what_was_written_is_found_with_and_without_a_vector() {
        let (shard, _dir) = shard("found", 2, 2);
        let posts = json!([
            put(7, "disk full", [1.0, 0.0]),
            put(9, "log rotate", [0.6, 0.8])
        ]);
        assert_eq!(call(&shard, "/write", 0, posts).await.0, 200);
        let mut question = json!({ "tenant": "ada", "text": "log", "vector": [1.0, 0.0] });
        let (status, body) = call(&shard, "/search", 1000, question.clone()).await;
        let found: Value = serde_json::from_str(&body).unwrap();
        assert_eq!((status, &found["words"][0]["id"]), (200, &json!(9)));
        assert_eq!(found["meaning"][0]["id"], 7);
        assert_eq!(found["meaning"][1]["title"], "log rotate");

        question["vector"] = Value::Null;
        let (_, body) = call(&shard, "/search", 1000, question.clone()).await;
        let found: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(
            (&found["meaning"], &found["words"][0]["id"]),
            (&json!([]), &json!(9))
        );

        question["vector"] = json!([3.0, 0.0]);
        let (status, body) = call(&shard, "/search", 1000, question).await;
        assert_eq!((status, body.as_str()), (400, "2 numbers of length 3"));
    }

    #[tokio::test]
    async fn work_that_cannot_be_done_in_time_is_refused() {
        let (shard, _dir) = shard("busy", 1, 1);
        let question = json!({ "tenant": "ada", "text": "log", "vector": null });
        // Somebody else's search is running and won't finish.
        let _admitted = Arc::clone(&shard.admitted).try_acquire_owned().unwrap();
        let running = Arc::clone(&shard.running).try_acquire_owned().unwrap();
        // One may wait, until its time is up.
        let start = Instant::now();
        let waits = call(&shard, "/search", 200, question.clone());
        let refused = async {
            tokio::time::sleep(Duration::from_millis(50)).await;
            let reply = call(&shard, "/search", 200, question.clone()).await;
            (reply, start.elapsed())
        };
        let (waited, (refused, at)) = tokio::join!(waits, refused);
        assert_eq!(waited, (504, "out of time".into()));
        assert!(start.elapsed() >= Duration::from_millis(200));
        // The next is told at once.
        assert_eq!(refused, (503, "too busy".into()));
        assert!(at < Duration::from_millis(150), "{at:?}");

        // The one that gave up left its place in the line.
        drop(running);
        assert_eq!(call(&shard, "/search", 200, question.clone()).await.0, 200);
        // Nobody is waiting any more, so nothing is started.
        assert_eq!(call(&shard, "/search", 0, question).await.0, 504);
    }

    #[tokio::test]
    async fn work_counts_until_it_ends_even_if_the_caller_leaves() {
        let (shard, _dir) = shard("leaves", 1, 0);
        let work = |_: &mut Memory| std::thread::sleep(Duration::from_millis(300));
        let caller = tokio::spawn({
            let shard = Arc::clone(&shard);
            async move { shard.run(Duration::from_secs(1), work).await }
        });
        tokio::time::sleep(Duration::from_millis(100)).await;
        caller.abort();
        assert!(caller.await.unwrap_err().is_cancelled());
        let next = shard.run(Duration::from_secs(1), |_| ()).await;
        assert_eq!(next.unwrap_err().1, "too busy", "the work is still running");
        tokio::time::sleep(Duration::from_millis(400)).await;
        shard.run(Duration::from_secs(1), |_| ()).await.unwrap();
    }
}
~~~

### Step 4: Start it, merge, and stop cleanly

Create `shard/src/main.rs`:

<!-- file: shard/src/main.rs -->
~~~rust
use std::{env, error::Error, net::SocketAddr, path::Path, sync::Arc, thread, time::Duration};

use shard::{Shard, router};
use tokio::{
    net::TcpListener,
    signal::unix::{SignalKind, signal},
};
use vsearch::store::Store;

const USAGE: &str = "usage: vsd STORE_DIR DIM ADDRESS [SEAL_AT]";
/// Merge once this many logs have been sealed.
const MERGE_AT: usize = 4;

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error>> {
    let args: Vec<String> = env::args().skip(1).collect();
    let (dir, dim, address, seal_at) = match args.as_slice() {
        [dir, dim, address] => (dir, dim, address, 10_000),
        [dir, dim, address, seal_at] => (dir, dim, address, seal_at.parse()?),
        _ => return Err(USAGE.into()),
    };
    let address: SocketAddr = address.parse()?;
    if !address.ip().is_loopback() {
        return Err("there's no authentication here: listen on loopback only".into());
    }
    let store = Store::open(Path::new(dir), dim.parse()?, seal_at)?;
    let cores = thread::available_parallelism()?.get();
    let running = (cores / 4).max(1);
    let shard = Shard::new(store, running, 8 * running);

    let merging = Arc::clone(&shard);
    thread::spawn(move || {
        loop {
            // The last segment is the one being written to.
            if merging.store.segments().len() > MERGE_AT
                && let Err(error) = merging.store.merge()
            {
                eprintln!("merge: {error}");
            }
            thread::sleep(Duration::from_secs(1));
        }
    });

    let mut stop = signal(SignalKind::terminate())?;
    let listener = TcpListener::bind(address).await?;
    eprintln!("{dir}: listening on {}", listener.local_addr()?);
    axum::serve(listener, router(shard))
        .with_graceful_shutdown(async move {
            stop.recv().await;
        })
        .await?;
    eprintln!("{dir}: every request answered, stopping");
    Ok(())
}
~~~

- **It runs a quarter of the machine's cores.** On this laptop, several shards share the processor. On a machine of its own, you'd raise it.
- **It refuses to listen anywhere but loopback.** Anyone who can reach this port can read every tenant's posts. In production, the shards sit on a private network with authenticated connections, as in [Tenancy and abuse control](../../../shared-units/tenancy-and-abuse-control/README.md).
- **`SIGTERM` drains.** It stops accepting, answers what it has, and exits. `SIGKILL` can't be caught, and it doesn't have to be: AI 06 lesson 09 made the store safe to kill.

~~~bash
cargo test --locked --manifest-path shard/Cargo.toml
cargo build --release --locked --manifest-path shard/Cargo.toml
~~~

<!-- run: cargo test --locked --manifest-path shard/Cargo.toml -->

### Step 5: Talk to it by hand

Start a shard with two-number vectors, write a post, and kill the process as rudely as you can. Then start it again and search:

~~~bash
VSD=$(find shard/target/release -maxdepth 1 -name vsd)
J='content-type: application/json'
$VSD stores/small 2 127.0.0.1:7001 &
curl -s -H "$J" localhost:7001/write -d '[{"put":{"id":7,"tenant":"ada","title":"disk full","body":"","vector":[1,0]}}]'
kill -9 %1
$VSD stores/small 2 127.0.0.1:7001 &
~~~

~~~text
$ curl -s -H "$J" localhost:7001/write -d '[{"put":{"id":7,"tenant":"ada","title":"disk full","body":"","vector":[1,0]}}]'
{"written":1}
$ curl -s -H "$J" localhost:7001/search -d '{"tenant":"ada","text":"full disk","vector":[0.8,0.6]}'
{"meaning":[{"id":7,"title":"disk full","score":0.8}],"words":[{"id":7,"title":"disk full","score":0.57536423}]}
$ curl -s -H "$J" -w ' %{http_code}' localhost:7001/search -d '{"tenant":"ada","text":"full disk","vector":[8,6]}'
2 numbers of length 10 400
$ curl -s localhost:7001/health
{"searching":0,"segments":[1]}
stores/small: listening on 127.0.0.1:7001
stores/small: listening on 127.0.0.1:7001
stores/small: every request answered, stopping
~~~

The post survived. The third request sends a vector of length 10 and is refused, as it was in the library. The last lines come from stopping it with a plain `kill`.

### Step 6: Overload it

Fill a store with real posts, using AI 06's `vs load`, and make one question to ask it. Create `lab/question.py`:

<!-- file: lab/question.py -->
~~~python
"""Print question N of the corpus as the body of a search. Usage: question.py N"""

import json
import sys
from pathlib import Path

sys.path.insert(0, "corpus")
import vecfile

n = int(sys.argv[1])
question = json.loads(Path("data/queries.jsonl").read_text().splitlines()[n])
dim, numbers = vecfile.read(Path("data/queries.vec"))
vector = [round(x, 7) for x in numbers[n * dim : (n + 1) * dim]]
print(json.dumps({"tenant": question["forum"], "text": question["text"], "vector": vector}))
~~~

~~~bash
VS=$(find vsearch/target/release -maxdepth 1 -name vs)    # build it first, if it isn't there
$VS load data stores/one
$VSD stores/one 384 127.0.0.1:7001 &
python3 lab/question.py 0 > /tmp/question.json
~~~

You need a load generator that isn't the slow part itself. Starting 3,000 `curl` processes isn't one: that spends its time starting processes. But a single `curl` can send many requests side by side:

~~~bash
for p in 1 4 32 64 128; do
  echo "$p at a time:"
  curl -s -Z --parallel-max $p -H "$J" -H 'x-budget-ms: 100' -d @/tmp/question.json \
    -o /dev/null -w '%{http_code}\n' "localhost:7001/search?n=[1-4000]" | sort | uniq -c
done
~~~

The shard ignores `?n=`. It's only there to make `curl` repeat itself. With times added, on the reference laptop:

| At a time | Answered | Refused (503) | Answers a second | Median | Slowest 1% |
|---|---|---|---|---|---|
| 1 | 4,000 | 0 | 302 | 3.1 ms | 5.9 ms |
| 4 | 4,000 | 0 | 948 | 3.9 ms | 4.8 ms |
| 32 | 4,000 | 0 | 1,164 | 26.7 ms | 29.1 ms |
| 64 | 738 | 3,262 | 1,004 | 35.0 ms | 50.4 ms |
| 128 | 726 | 3,274 | 1,001 | 36.7 ms | 66.4 ms |

Compare it with your answers from Step 1:

- **From 4 to 32 callers, the rate hardly moves and the wait grows sevenfold.** All they gain is a place in line.
- **Past 36, the shard says no.** It still does about 1,000 searches a second, and the ones it accepts take about 36 ms, close to what you worked out. Without a limit, 128 callers would all wait over 100 ms, and it would keep getting worse.
- **Refusing costs a little.** Answers a second drop from 1,164 to about 1,000, most likely because this `curl` sends its next request the moment one is refused, and reading each takes time too. A well-behaved caller waits first.

### Step 7: Break it: let the permits go with the request

In `run`, move the `_permits` line out of the closure, to just above `let done = …`. It still compiles, and searches still work. Predict what an impatient client could now do, then run the tests:

~~~text
thread 'tests::work_counts_until_it_ends_even_if_the_caller_leaves' (509375) panicked at src/lib.rs:293:25:
called `Result::unwrap_err()` on an `Ok` value: ()
note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace
~~~

The caller left after 100 ms, and a second search started while the first was still running. A client that connects, hangs up and repeats could fill every core, while the shard reports that nothing is running. Put the line back.

## Check it

~~~bash
cargo test --locked --manifest-path shard/Cargo.toml
cargo clippy --locked --manifest-path shard/Cargo.toml --all-targets -- -D warnings
cargo clippy --locked --manifest-path vsearch/Cargo.toml --all-targets -- -D warnings
~~~

<!-- run: cargo clippy --locked --manifest-path shard/Cargo.toml --all-targets -- -D warnings && cargo clippy --locked --manifest-path vsearch/Cargo.toml --all-targets -- -D warnings -->

The three shard tests pass, and under heavy load you see only 200 and 503.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `already open in another process` | The last `vsd` is still running. `pkill -x vsd` stops them all |
| Everything is 504 | `x-budget-ms` is missing its number, or it's shorter than one search |
| `Failed to parse the request body as JSON` | Rust refuses fields it doesn't know. Check the spelling, and that `vector` holds numbers |
| It never refuses anything | The load generator is the slow part. Compare its rate with Step 6 |
| `kill` doesn't stop it | It's waiting for requests to finish. A second later it should be gone |

Next: [Scatter and gather](02-scatter-and-gather.md).
