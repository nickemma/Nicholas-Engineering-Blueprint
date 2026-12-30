# 06 Measure it, and run the gate

## The problem

Somebody from the shop's team will ask you two questions before they let this on their machines. "How much slower does it make us?" And: "How do we know that it still works after your next change?"

"Not much" and "I've tried it" aren't answers.

## The mental model

- **There's the price of a question, and there's what a visitor feels.** The first is a number in nanoseconds, and you need it to understand the second. But people wait for the second.
- **The slow ones count.** 99 of 100 visitors are served within some time. That's the number in which trouble shows first.
- **For a refusal, the time until you hear of it isn't the time until it works.** It works *before* the thing happens. That's the difference to Part 04, and it's worth saying out loud.
- **A check that has never failed says nothing.** The gate will make mistakes in your agent, one at a time, and wants your check to notice.

## The pattern

Without and with, in turns. The worst case next to the normal one. One command that says yes or no, and one page that says what your numbers don't show.

## Build it

### Step 1. Visitors, a storm and a flood

<!-- edit: tries/src/main.rs -->
~~~rust
//! tries hold SOCKET: somebody else's program that listens.
~~~
~~~rust
//! tries hold ADDRESS: somebody else's program that listens, at a path or at 127.0.0.1:PORT.
//! tries load COUNT PATH: visitors of the shop, one after the other. tries storm COUNT FILE: opens a file again and again.
//! tries flood COUNT: asks for COUNT different things that aren't allowed.
~~~

<!-- edit: tries/src/main.rs -->
~~~rust
use std::io::{Result, Write};
~~~
~~~rust
use std::io::{Read, Result, Write};
~~~

<!-- edit: tries/src/main.rs -->
~~~rust
use std::process::{Command, exit};
~~~
~~~rust
use std::process::{Command, exit};
use std::time::Instant;
~~~

<!-- edit: tries/src/main.rs -->
~~~rust
}

fn main() {
~~~
~~~rust
}

fn load(count: usize, path: &str) -> Result<()> {
    let mut times = vec![];
    for _ in 0..count {
        let begin = Instant::now();
        let mut shop = TcpStream::connect("127.0.0.1:8080")?;
        write!(shop, "GET {path} HTTP/1.0\r\n\r\n")?;
        shop.read_to_end(&mut vec![])?;
        times.push(begin.elapsed().as_secs_f64() * 1000.0);
    }
    times.sort_by(f64::total_cmp);
    print!("{:7.3} ms, 99 of 100 in {:7.3} ms", times[count / 2], times[count * 99 / 100]);
    Ok(())
}

fn storm(count: u32, file: &str) {
    let begin = Instant::now();
    for _ in 0..count {
        let _ = OpenOptions::new().write(true).open(file);
    }
    print!("{:5} ns", begin.elapsed().as_nanos() / count as u128);
}

fn main() {
~~~

<!-- edit: tries/src/main.rs -->
~~~rust
            exit(1);
~~~
~~~rust
            exit(1);
        }
        ["hold", address] if address.contains(':') => {
            for visitor in TcpListener::bind(address).unwrap().incoming() {
                drop(visitor);
            }
~~~

<!-- edit: tries/src/main.rs -->
~~~rust
        ["root", agent] => root(agent.parse().unwrap()),
        _ => panic!("tries enter SERVICE USER PROGRAM... | hold SOCKET | all | root PID"),
~~~
~~~rust
        ["load", count, path] => load(count.parse().unwrap(), path).unwrap(),
        ["storm", count, file] => storm(count.parse().unwrap(), file),
        ["flood", count] => (0..count.parse::<u32>().unwrap()).for_each(|i| {
            let address = std::net::Ipv4Addr::from((127 << 24) + i); // one that's on this machine, and each time another one
            drop(TcpStream::connect((address, 4444)));
        }),
        ["root", agent] => root(agent.parse().unwrap()),
        _ => {
            panic!("tries enter SERVICE USER PROGRAM... | hold ADDRESS | all | root PID | load COUNT PATH | storm COUNT FILE | flood COUNT")
        }
~~~

<!-- edit: vm.sh -->
~~~bash
# vm.sh SCRIPT [FILE...]: boots the VM, runs the script in it as root, and puts what it leaves in /lab/out into out/.
~~~
~~~bash
# vm.sh SCRIPT [FILE...]: boots the VM, runs the script in it as root, and puts what it leaves in /lab/out into out/, or into $OUT.
~~~

<!-- edit: vm.sh -->
~~~bash
lab=$(cd "$(dirname "$0")" && pwd)
~~~
~~~bash
lab=$(cd "$(dirname "$0")" && pwd)
out=${OUT:-$lab/out}
~~~

<!-- edit: vm.sh -->
~~~bash
rm -rf "$lab/out" && mkdir -p "$lab/out"
kvm=()
[[ -w /dev/kvm ]] && kvm=(--device /dev/kvm --group-add "$(stat -c %g /dev/kvm)")
docker run --rm --network none "${kvm[@]}" --user "$(id -u):$(id -g)" \
    -v "$in:/in:ro" -v "$lab/out:/out" watch-vm "${VM_SECONDS:-60}" < /dev/null | tr -d '\r' | sed 's/\x1b\[[0-9;?]*[a-zA-Z]//g; s/\x1bc//g' |
    grep -v -E '^(SeaBIOS|iPXE|Booting from|$)|reboot: Power down' || true
[[ -s $lab/out/status ]] || { echo "vm.sh: the VM didn't get to the end" >&2; exit 1; }
status=$(< "$lab/out/status") && rm "$lab/out/status"
~~~
~~~bash
rm -rf "$out" && mkdir -p "$out"
kvm=()
[[ -w /dev/kvm ]] && kvm=(--device /dev/kvm --group-add "$(stat -c %g /dev/kvm)")
docker run --rm --network none "${kvm[@]}" --user "$(id -u):$(id -g)" \
    -v "$in:/in:ro" -v "$out:/out" watch-vm "${VM_SECONDS:-60}" < /dev/null | tr -d '\r' | sed 's/\x1b\[[0-9;?]*[a-zA-Z]//g; s/\x1bc//g' |
    grep -v -E '^(SeaBIOS|iPXE|Booting from|$)|reboot: Power down' || true
[[ -s $out/status ]] || { echo "vm.sh: the VM didn't get to the end" >&2; exit 1; }
status=$(< "$out/status") && rm "$out/status"
~~~

<!-- file: policies/cost.json -->
~~~json
{
  "version": 1,
  "services": [
    {
      "name": "shop",
      "mode": "refuse",
      "starts": ["/srv/shop", "/bin/sh", "/bin/cat", "/bin/wc", "/bin/gzip", "/srv/tries"],
      "connects": ["127.0.0.1:5433"],
      "listens": ["127.0.0.1:8080"],
      "writes": ["/srv/backup/"]
    }
  ]
}
~~~

<!-- file: guest/cost.sh -->
~~~bash
# What does the watch cost? In turns without it and with it, because a machine changes while we measure.
. ./town.sh
town
killall nc; tries hold 127.0.0.1:5433 & # the pretend database, but one that can take thousands of visitors
cp tries /srv/
echo old > /srv/backup/old && chown shop /srv/backup/old
echo old > /tmp/old && chown shop /tmp/old
open_desk
people policy cost.json
start_agent machine-1; sleep 0.5; open_shop
off() { kill -9 $agent; wait $agent 2> /dev/null; rm -rf /sys/fs/bpf/agent-1; } # only somebody outside of the services can do this
round() {
    echo "$1  an order: $(tries load 3000 '/order?id=2026-12-28-101')"
    echo "$1  a report: $(tries load 300 '/report?day=2026-12-28')"
    echo "$1  open a file: $(in_shop /srv/tries storm 200000 /srv/backup/old), one that isn't allowed: $(in_shop /srv/tries storm 200000 /tmp/old)"
}
for i in 1 2 3; do
    off; round "without"
    start_agent machine-1; sleep 0.5; round "with   "
done
people machines
~~~

<!-- run: bin/desk sign keys/ada.secret policies/cost.json > signed/cost.json && cargo fmt --all && cargo clippy -q --all-targets -- -D warnings && ./build.sh && ./vm.sh guest/cost.sh bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json -->

~~~bash
bin/desk sign keys/ada.secret policies/cost.json > signed/cost.json
cargo fmt --all && cargo clippy -q --all-targets -- -D warnings
./build.sh
./vm.sh guest/cost.sh bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json
~~~

~~~text
$ bin/desk sign keys/ada.secret policies/cost.json > signed/cost.json
$ cargo fmt --all && cargo clippy -q --all-targets -- -D warnings
$ ./build.sh
$ ./vm.sh guest/cost.sh bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json
version 1 is the newest
without  an order:   0.168 ms, 99 of 100 in   0.333 ms
without  a report:   2.593 ms, 99 of 100 in   3.890 ms
without  open a file:  3613 ns, one that isn't allowed:  3623 ns
with     an order:   0.166 ms, 99 of 100 in   0.325 ms
with     a report:   2.602 ms, 99 of 100 in   3.296 ms
with     open a file:  4427 ns, one that isn't allowed:  2998 ns
without  an order:   0.194 ms, 99 of 100 in   0.379 ms
without  a report:   2.617 ms, 99 of 100 in   3.381 ms
without  open a file:  3571 ns, one that isn't allowed:  3551 ns
with     an order:   0.170 ms, 99 of 100 in   0.362 ms
with     a report:   2.613 ms, 99 of 100 in   3.689 ms
with     open a file:  4526 ns, one that isn't allowed:  3090 ns
without  an order:   0.191 ms, 99 of 100 in   0.334 ms
without  a report:   2.574 ms, 99 of 100 in   3.320 ms
without  open a file:  3601 ns, one that isn't allowed:  3552 ns
with     an order:   0.173 ms, 99 of 100 in   0.359 ms
with     a report:   2.628 ms, 99 of 100 in   3.299 ms
with     open a file:  5562 ns, one that isn't allowed:  3015 ns
newest: version 1, everywhere
machine-1  version 1  lost 159012  here
~~~

Compare "without" and "with" for the same line, and then compare the three rounds of "without" with *each other*. If the difference between two rounds of the same thing is as large as the one between the two things, then you haven't measured a difference. For the visitors, that's how it is here. For opening a file, it isn't: there, a question costs a bit less than a microsecond in two rounds and two microseconds in the third, and most of it is the path. Something that isn't allowed is even cheaper than without the agent, for the kernel has less to do.

The shop opens few files for writing. Something that opens a thousand of them for each visitor would notice you. Say that, too.

And look at the last line: under the storm, the machine has *lost* reports. Not one refusal, mind you, only the news of it.

### Step 2. When do you hear of it?

<!-- file: guest/notice.sh -->
~~~bash
# How long does it take until a person could know? And what if somebody makes noise?
. ./town.sh
town
cp tries /srv/
open_desk
people policy cost.json
start_agent machine-1; sleep 0.5; open_shop; sleep 0.5
> out/desk.txt
for i in $(seq 60); do
    ask "/report?day=x;echo>/tmp/$i;" > /dev/null
    sleep 0.0$((i % 10))
done
sleep 0.5
grep -o '[0-9]* ms ago' out/desk.txt | sort -n | awk '{ a[NR] = $1 } END { print NR " refusals. The desk heard of half of them within " a[int(NR / 2)] " ms, and of the last one after " a[NR] " ms" }'
echo "== a flood, and an attack in the middle of it"
in_shop /srv/tries flood 300000 &
sleep 0.1
echo "the attack: $(ask '/report?day=x;id;')"
wait $!
sleep 1
people machines
echo "different connections that the desk has heard of: $(people wishes | grep -c 4444)"
people wishes | grep /bin/id || echo "and not a word about /bin/id"
~~~

<!-- file: guest/many.sh -->
~~~bash
# How many machines can one desk look after?
. ./town.sh
open_desk
people policy cost.json
for n in 100 1000; do
    desk pretend 127.0.0.1:9000 $n > out/pretend.txt 2>&1 & crowd=$!
    sleep 2
    a=$(awk '{ print $14 + $15 }' /proc/$desk/stat); sleep 4; b=$(awk '{ print $14 + $15 }' /proc/$desk/stat)
    echo "$n machines: the desk needs $(((b - a) / 4)) % of a processor, and $(grep VmRSS /proc/$desk/status | grep -o '[0-9]*') kB. $(people machines | grep -c 'here$') are here"
    kill $crowd; wait $crowd 2> /dev/null
done
true
~~~

<!-- run: ./vm.sh guest/notice.sh bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json && ./vm.sh guest/many.sh bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json -->

~~~bash
./vm.sh guest/notice.sh bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json
./vm.sh guest/many.sh bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json
~~~

~~~text
$ ./vm.sh guest/notice.sh bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json
version 1 is the newest
60 refusals. The desk heard of half of them within 96 ms, and of the last one after 190 ms
== a flood, and an attack in the middle of it
the attack: 0
newest: version 1, everywhere
machine-1  version 1  lost 287001  here
different connections that the desk has heard of: 9939
and not a word about /bin/id
$ ./vm.sh guest/many.sh bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json
version 1 is the newest
100 machines: the desk needs 2 % of a processor, and 13680 kB. 101 are here
1000 machines: the desk needs 22 % of a processor, and 41868 kB. 1001 are here
~~~

The agent calls five times a second, so you hear of a refusal after 100 ms on average, and after 200 at the latest. That's a decision, and you know its price from the last lines: a thousand machines cost the desk a part of one processor. With one call a second, it'd be a fifth of that.

Then there's the flood: 300,000 different forbidden wishes, and an attack in the middle. The attack is refused, for it's one like any other. But the *report* about it is gone. You know this smoke screen from Part 04. There, it helped the attacker. Here, it only hides what they wanted, and `lost` shouts louder than any single line. Should the desk call somebody when that number moves? Decide it, and write it down.

### Step 3. One command

<!-- file: check.sh -->
~~~bash
#!/usr/bin/env bash
# check.sh: everything that has to be true before this agent goes to a machine. The dangerous parts run in VMs, side by side.
set -euo pipefail
cd "$(dirname "$0")"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
fail() { echo "check: $*" >&2; exit 1; }

cargo fmt --all --check
cargo clippy -q --all-targets -- -D warnings
cargo test -q > "$work/tests" 2>&1 || { cat "$work/tests"; fail "a test of the agent fails"; }
test -z "$(gofmt -l desk)" || fail "gofmt desk"
(cd desk && go vet ./... && go test ./... > "$work/tests" 2>&1) || { cat "$work/tests"; fail "a test of the desk fails"; }
./build.sh

for script in ways root rogue away month; do
    OUT=$work/$script ./vm.sh "guest/$script.sh" bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json > "$work/$script.txt" 2>&1 &
done
wait
has() { # has SCRIPT COUNT WORDS: so many lines of the script's output have these words
    local found
    found=$(grep -cF -- "$3" "$work/$1.txt") || true
    [[ $found == "$2" ]] || { cat "$work/$1.txt" >&2; fail "guest/$1.sh: '$3' is there $found times, and not $2"; }
}
has ways 26 "  " # as many as there are tries
has ways 2 WORKS
has ways 1 "by an allowed one, under another name    WORKS"
has ways 1 "leave an empty file                          WORKS"
has root 12 "no (permission denied)"
has root 0 WORKS
has rogue 2 "not what the desk gave us"
has rogue 0 uid=
has away 7 ": 0"
has away 0 uid=
has away 0 noticed # not even a service that nobody knows yet
has away 1 "a report: 40"
has away 1 "when it's back: 1"
has away 1 "3  refused  shop  starts /bin/id" # also what was refused while there was no agent
has away 1 "2  refused  shop  starts /bin/id"
has month 1 "newest: version 2, everywhere"
has month 1 "newest: version 3, STOPPED on machine-1, because: shop starts /bin/gzip"
has month 2 "pretend-1  version 2"
echo "all good"
~~~

<!-- run: chmod +x check.sh && ./check.sh -->

~~~bash
chmod +x check.sh
./check.sh
~~~

~~~text
$ chmod +x check.sh
$ ./check.sh
all good
~~~

Each `has` is a sentence from one of your lessons. The two ways that are still open are in there by name. If a new kernel closes one of them, you want to know that, too. Then somebody has to change the design, and not only the test.

Commit your work.

### Step 4. The gate

The shop's team comes with a wish: "Once a year, we need to look at the orders with `sort` for an hour. Can we have an exception?" Of course they can. And everybody who has ever worked in security knows what happens to exceptions: nobody takes them away again.

So yours get an end, and nobody has to remember it. No lesson shows you how. [The gate's page](../gate/README.md) tells you what's wanted.

~~~bash
bash "$blueprint/3-tracks/security/07-capstone-runtime-agent/gate/run.sh" "$PWD"
~~~

`$blueprint` is your clone of the Blueprint.

### Step 5. Say what it's worth

Write `results/README.md`, with a table of your numbers and the machine that they're from. And then the more important part, at least three things that your numbers *don't* show. Some to begin with:

- Everything here ran in a VM with two processors and one small shop. What about 200 services and 64 processors?
- Your list of ways around it comes from people. What would a fuzzer find that calls system calls at random?
- What did the shop cost you in `watch`? Is that the same as in `refuse`?

Then go back to your `DESIGN.md`, and write its last section, **What changed**. Most people were wrong in their answer to question 2 or 5. What about you?

## Check it

1. Why do we measure "without" again in each round, and not only once at the beginning?
2. The desk hears of half of the refusals within 100 ms. An attacker needs 5 ms. Why isn't that a problem here, and was one in Part 04?
3. Your check runs five VMs at once. What could go wrong on a slow machine, and how would you tell that from a real mistake?

<details><summary>Answers</summary>

1. The machine changes while we measure. It gets warm, and other programs begin to work. In turns, both sides get the same share of that.
2. There, the 5 ms were enough to do everything, and you'd read about it afterwards. Here, the kernel says no before it happens. The report is for the person who has to find the hole.
3. Something may take longer than a script waits. Then a line is missing, and it looks like a hole. So wait for something that you can see, like "ready", and not for a number of seconds, wherever you can. Where the lab still sleeps, it's a compromise. If a test fails only when a lot is going on, measure what's slow before you make the sleep longer. That's how we found the 3.5 seconds in lesson 04.

</details>

**Explain it:** To the shop's team: what they get, what it costs, what they have to do differently from now on, and the two things that it doesn't stop.

**Read.** The page of Tetragon about [enforcement](https://tetragon.io/docs/concepts/enforcement/). They also have two ways to say no: one replaces the answer, and the other one kills the process. Which one is yours? What's the danger of the other one?
