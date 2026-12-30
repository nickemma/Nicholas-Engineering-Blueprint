# 05 Measure it, and run the gate

## The problem

Your guard is right, as far as you know. Two questions are open. Is it fast enough, also when somebody floods it? And how does somebody who *isn't* you find out, in a year, after forty changes, that it's still right?

## The mental model

- **Measure what the user waits for.** How many messages a second is one number. How long a reading needs until it's in the office is the one that somebody will ask about.
- **For a guard, a steady time is a feature.** If a reading needs longer when a lot is going on in the factory, then the office learns something from the time alone. So we want the *same* delay, quiet or loud.
- **A check that has never failed says nothing.** You've seen a judge that was blind at the edge. The gate will make eighteen copies of your guard and put a mistake into all but one of them.

## The pattern

One command that says yes or no. One that measures. And one page that says what it's worth.

## Build it

### Step 1. One command

<!-- file: check.sh -->
~~~bash
#!/usr/bin/env bash
# check.sh: everything that has to be true before this guard goes anywhere. No Docker, and no network.
set -euo pipefail
cd "$(dirname "$0")"
yeses=$(mktemp)
trap 'rm -f "$yeses"' EXIT
cargo fmt --all --check
cargo clippy -q --workspace --all-targets -- -D warnings
cargo test -q
python3 judge.py ask 50000
./fuzz.sh machines.txt "$yeses" "$RANDOM" 1000000
python3 judge.py yeses "$yeses"
echo "all good"
~~~

The fuzzer gets another seed each time. If it finds something one day, `$yeses` is gone, but the message is in the output, and that becomes your next test.

<!-- run: chmod +x check.sh && { ./check.sh > check.out 2>&1 || { cat check.out; exit 1; }; } && grep -E 'messages|times yes|all good' check.out && rm check.out -->

~~~bash
chmod +x check.sh
./check.sh 2>&1 | grep -E 'messages|times yes|all good'
~~~

~~~text
$ chmod +x check.sh
$ ./check.sh 2>&1 | grep -E 'messages|times yes|all good'
50000 messages, 10569 times yes, 0 of them wrong
1000000 messages, 84 in the corpus, 152 edges, 895 times yes
895 times yes, 0 of them wrong
all good
~~~

### Step 2. How fast, and how long

<!-- edit: lab/src/main.rs -->
~~~rust
//! The world around the guard, for the lab: a factory, an office, and somebody who has taken over the low side.
use std::error::Error;
~~~
~~~rust
//! The world around the guard, for the lab: a factory, an office, and somebody who has taken over the low side.
mod bench;

use std::error::Error;
~~~

<!-- edit: lab/src/main.rs -->
~~~rust
use std::time::{Duration, SystemTime, UNIX_EPOCH};
~~~
~~~rust
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
~~~

<!-- edit: lab/src/main.rs -->
~~~rust
        ["knock", ref addresses @ ..] => knock(addresses),
        ["rogue", dir] => rogue(dir),
        ["liar", dir] => liar(dir),
        _ => Err("lab factory ADDRESS | office ADDRESS MANNERS | knock ADDRESS... | rogue DIR | liar DIR".into()),
    }
~~~
~~~rust
        ["load", address, what, connections, seconds] => bench::load(address, what, connections.parse()?, seconds.parse()?),
        ["delay", address, office, every] => bench::delay(address, office, every.parse()?),
        ["knock", ref addresses @ ..] => knock(addresses),
        ["rogue", dir] => rogue(dir),
        ["liar", dir] => liar(dir),
        _ => Err("lab factory ADDRESS | office ADDRESS MANNERS | knock ADDRESS... | rogue DIR | liar DIR | load ADDRESS good|bad CONNECTIONS SECONDS | delay ADDRESS OFFICE EVERY".into()),
    }
}

const MACHINES: [&str; 8] = ["press-01", "press-02", "oven-01", "oven-02", "pump-01", "pump-02", "pump-03", "pump-04"];

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).expect("the clock is before 1970").as_secs()
~~~

<!-- edit: lab/src/main.rs -->
~~~rust
    let machines = ["press-01", "press-02", "oven-01", "oven-02", "pump-01", "pump-02", "pump-03", "pump-04"];
    let mut guard = TcpStream::connect(address)?;
    for round in 0.. {
        let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
        for (i, machine) in machines.iter().enumerate() {
~~~
~~~rust
    let mut guard = TcpStream::connect(address)?;
    for round in 0.. {
        let now = now();
        for (i, machine) in MACHINES.iter().enumerate() {
~~~

<!-- edit: lab/src/main.rs -->
~~~rust
    let start = std::time::Instant::now();
~~~
~~~rust
    let start = Instant::now();
~~~

<!-- file: lab/src/bench.rs -->
~~~rust
//! How much does the guard take, and how long does a reading need?
use crate::{MACHINES, Result, now};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::sync::mpsc::channel;
use std::thread::{sleep, spawn};
use std::time::{Duration, Instant};

const KINDS: [(&str, usize); 3] = [("pressure", 1), ("speed", 50), ("temperature", 1)];

fn message(source: usize, steps: usize) -> String {
    let (kind, step) = KINDS[source % 3];
    format!("{{\"machine\":\"{}\",\"kind\":\"{kind}\",\"value\":{}.0,\"at\":{}}}\n", MACHINES[source / 3], steps * step, now())
}

/// Sends as much as the guard takes. At the end, we say that we're done and wait until the guard has read everything and hangs up.
pub fn load(address: &str, what: &str, connections: usize, seconds: f64) -> Result<()> {
    let start = Instant::now();
    let threads: Vec<_> = (0..connections)
        .map(|_| {
            let (mut guard, bad) = (TcpStream::connect(address)?, what == "bad");
            Ok(spawn(move || {
                let mut sent = 0;
                while start.elapsed().as_secs_f64() < seconds {
                    let mut text: String = (0..240).map(|i| message(i % 24, 1 + i % 120)).collect();
                    if bad {
                        text = text.replace("\"value\"", "\"note\"");
                    }
                    guard.write_all(text.as_bytes()).expect("the guard has hung up");
                    sent += 240;
                }
                guard.shutdown(Shutdown::Write).expect("can't say that we're done");
                let _ = guard.read(&mut [0; 1]);
                sent
            }))
        })
        .collect::<Result<_>>()?;
    let sent: usize = threads.into_iter().map(|thread| thread.join().expect("a thread has died")).sum();
    println!("{what}, {connections} connections: {:.0} messages a second", sent as f64 / start.elapsed().as_secs_f64());
    Ok(())
}

/// Sends 480 readings, spread over the time, and notes when each comes to the office. We play the office, too.
pub fn delay(address: &str, office: &str, every: f64) -> Result<()> {
    let (listener, (to_us, from_office)) = (TcpListener::bind(office)?, channel());
    spawn(move || {
        for mut connection in listener.incoming().flatten() {
            let lines = BufReader::new(connection.try_clone().expect("a second handle")).lines().map_while(std::result::Result::ok);
            for line in lines {
                let end = line.contains("\"readings\"");
                let _ = to_us.send((Instant::now(), line));
                if end {
                    let _ = connection.write_all(b"ok\n");
                    break;
                }
            }
        }
    });

    let mut guard = TcpStream::connect(address)?;
    let mut sent = HashMap::new();
    for i in 0..480 {
        let text = message(i % 24, 1 + i / 24);
        let reading = text.split("\"at\"").next().unwrap_or_default().trim_start_matches('{').trim_end_matches(',').to_string();
        sent.insert(reading, Instant::now());
        guard.write_all(text.as_bytes())?;
        sleep(Duration::from_secs_f64(every * 1.3 / 24.0)); // each machine has one for each frame, and a bit less
    }
    sleep(Duration::from_secs_f64(every + 1.0));

    let mut took: Vec<f64> = vec![];
    for (when, line) in from_office.try_iter() {
        let reading = line.split_once(',').map_or("", |(_, rest)| rest.trim_end_matches('}')).to_string();
        took.extend(sent.remove(&reading).map(|start| (when - start).as_secs_f64() * 1000.0));
    }
    took.sort_by(f64::total_cmp);
    let at = |part: f64| took[(took.len() as f64 * part) as usize];
    println!("{} of 480 have come. p50 {:.0} ms, p99 {:.0} ms, longest {:.0} ms", took.len(), at(0.5), at(0.99), took[took.len() - 1]);
    Ok(())
}
~~~

How do you measure somebody who never answers? `load` sends for three seconds, then says "I'm done" and waits until the guard hangs up. The guard only does that when it has read everything. So we know how many messages it has really taken, and not just how many we've thrown at it.

<!-- file: bench.sh -->
~~~bash
#!/usr/bin/env bash
# bench.sh [SECONDS]: both halves on this machine, a frame every SECONDS, and three measurements.
set -euo pipefail
cd "$(dirname "$0")"
every=${1:-1}
cargo build -q --release --workspace
dir=$(mktemp -d)
target/release/high machines.txt 127.0.0.1:7000 "$dir" "$every" > "$dir/high.txt" 2>&1 & high=$!
target/release/low machines.txt "$dir" 127.0.0.1:7100 > "$dir/low.txt" 2>&1 & low=$!
trap 'kill $high $low 2> /dev/null; rm -rf "$dir"' EXIT
sleep 0.5
echo "== how long a reading needs, while it's quiet"
target/release/lab delay 127.0.0.1:7000 127.0.0.1:7100 "$every"
echo "== while eight others send bad messages, as many as they can"
target/release/lab load 127.0.0.1:7000 bad 8 "$(python3 -c "print($every * 27 + 1)")" > "$dir/load.txt" & load=$!
target/release/lab delay 127.0.0.1:7000 127.0.0.1:7100 "$every"
wait "$load"
cat "$dir/load.txt"
echo "== how much it takes"
for connections in 1 8; do
    for what in good bad; do target/release/lab load 127.0.0.1:7000 $what $connections 3; done
done
~~~

~~~bash
chmod +x bench.sh
./bench.sh
~~~

~~~text
$ chmod +x bench.sh
$ ./bench.sh
== how long a reading needs, while it's quiet
480 of 480 have come. p50 498 ms, p99 991 ms, longest 999 ms
== while eight others send bad messages, as many as they can
480 of 480 have come. p50 500 ms, p99 991 ms, longest 1000 ms
bad, 8 connections: 5891499 messages a second
== how much it takes
good, 1 connections: 4395041 messages a second
bad, 1 connections: 5325206 messages a second
good, 8 connections: 6628085 messages a second
bad, 8 connections: 5830601 messages a second
~~~

This was one laptop with 16 threads, and the ones who send ran on it, too. Yours will say something else. What to look at:

- **The delay is the same, quiet or loud.** Half a second in the middle and one second at most: that's simply the waiting time for the next frame. Eight others were sending bad messages as fast as they could, more than five million a second, and it made no difference.
- **It's slow on purpose.** With a frame every tenth of a second, it would be ten times faster, and ten times more could be hidden in it. This isn't a number to be proud of or ashamed of. It's a decision.
- **Millions of messages a second** for a factory that sends 125. That's not for the factory. It's for the day on which somebody floods the guard, and the others still want to be heard.

### Step 3. Your numbers

Make a directory `results/`, and put a `README.md` in it. Write down your machine, your numbers, and at least three things that they *don't* show. (Ours: the network between the factory and the guard was our own memory. Nobody has cut the power. And there were eight machines, not three hundred.)

Then open `DESIGN.md` and write a last section, `## What changed`. Compare with what you wrote before lesson 01. Which attack had you not thought of? What have you decided differently, and why? And write down who has to sign that a page every two hours can leak.

### Step 4. The gate

The gate wants one thing that no lesson has shown you: **alarms.** You'll find it in [Gate](../gate/README.md). It looks like an hour's work. It has three traps in it, and you've got everything you need to find them.

~~~bash
bash "$blueprint/3-tracks/security/08-capstone-guard/gate/run.sh" "$PWD"
~~~

When it passes, package your work. The archive is what you show others: it can be checked without the Blueprint.

~~~bash
bash "$blueprint/3-tracks/security/08-capstone-guard/gate/export.sh" "$PWD" results ~/guard.tar.gz
~~~

## Break it

The strangest bug of this capstone wasn't in the guard, but in its test. When we wrote the gate, it copied the lab, changed the copy, and ran the tests there. Seven of the mistakes weren't noticed, among them "the low side may write on the wire". The test for that was there, and it was right!

For three of them, a test was missing or too weak. For the other four, it was this line:

~~~rust
Command::new(env!("CARGO_BIN_EXE_high"))
~~~

`env!` is replaced when the *test* is compiled. In the copy, Cargo saw that the test hadn't changed, and didn't compile it again. So the test in the copy started the program of the *original*. It was testing the wrong guard, and it was green.

Try to find it: write the line back into `tests/halves.rs`, build, copy the whole directory with `cp -a`, change the wire's `0o640` in the copy to `0o660`, and run `cargo test` there. What would have told you earlier?

## Check it

1. Your boss sees "p50: 500 ms" and says that a good system answers in 5. What do you say?
2. Why does `load` wait until the guard has hung up?
3. The gate starts one copy without any mistake. What for?
4. You leave the company. What does your successor need to change the guard and still be sure?

<details><summary>Answers</summary>

1. That it's the price for a promise: every reading waits for the next frame, so nobody can read anything from the time at which it arrives, and little can be hidden. If the office needs it faster for a good reason, we can change one number. Then the leak grows, and somebody has to sign that.
2. Otherwise we'd count messages that are still in some buffer. With bigger buffers, the guard would look faster, though it does the same work.
3. If your check fails there, too, then it doesn't fail because of the mistakes, and all the other results are worthless.
4. `check.sh`, which says quickly whether it still holds. The design with its reasons and its leftover risks. And the knowledge that the check itself has been checked.

</details>

**Explain it:** Five minutes, to somebody who's never heard of guards: what it does, what it can't do, and how you know. Record yourself. You'll need this in an interview.

**Read.** [How complex systems fail](https://how.complexsystems.fail/), by Richard Cook. It was written about hospitals.
