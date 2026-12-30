# 07 What it costs

## The problem

Your sensor hooks into each opened file on the machine. Every program waits for it, without knowing. The shop's people will ask one question before they let you in: *"How much slower does it get?"* If you don't have a number, the answer is no.

There's a second price that nobody asks about. If the sensor can't keep up, it loses events. And whoever wants to hide something can *make* it lose them.

## The mental model

- **Work in the kernel's half is paid by the program that's being watched.** Work in the other half is paid by the machine. The disk is paid by you.
- **There's a worst case, and there's daily life.** Both are true. A program that does nothing but open files is the worst case. A shop does other things in between.
- **What you leave out is cheaper than what you make faster.** An event that never leaves the kernel costs nearly nothing.
- **But what you leave out, you don't see.** Each shortcut in a sensor is a new blind spot. So each one needs a test, just like an exception in a rule.

## The pattern

Measure the same work with and without the sensor, several times, in turns. Find out what the noise consists of. Leave out what you know already, as early as possible. And run all recorded attacks again.

## Build it

### Step 1. Two prices

<!-- edit: actor/src/main.rs -->
~~~rust
            let n: usize = n.parse().unwrap();
~~~
~~~rust
            let n: usize = n.parse().unwrap();
            let begin = std::time::Instant::now();
~~~

<!-- edit: actor/src/main.rs -->
~~~rust
        }
        ["connect", address] => println!("actor: {:?}", TcpStream::connect(address).map(drop).map_err(|e| e.kind())),
        ["read", ref files @ ..] => println!("actor: read {}", files.iter().filter(|f| std::fs::read(f).is_ok()).count()),
        ["ways"] => ways::all(),
        _ => panic!("actor storm N | connect ADDRESS | read FILE... | ways"),
~~~
~~~rust
            println!("{:.0} ns for each open", begin.elapsed().as_nanos() as f64 / n as f64);
        }
        ["connect", address] => println!("actor: {:?}", TcpStream::connect(address).map(drop).map_err(|e| e.kind())),
        ["read", ref files @ ..] => println!("actor: read {}", files.iter().filter(|f| std::fs::read(f).is_ok()).count()),
        ["slip", from, to] => {
            // Write a harmless file, move it, and write it once more.
            std::fs::write(from, "nothing\n").unwrap();
            std::fs::rename(from, to).unwrap();
            std::fs::write(to, "something\n").unwrap();
        }
        ["ways"] => ways::all(),
        _ => panic!("actor storm N | connect ADDRESS | read FILE... | slip FROM TO | ways"),
~~~

<!-- file: guest/cost.sh -->
~~~bash
# The same work, three times without a sensor and three times with it.
. ./town.sh
town 2> /dev/null
shop() { # 300 visitors, one after the other
    open_shop
    begin=$(cut -d ' ' -f 1 /proc/uptime)
    i=0; while [ $i -lt 300 ]; do ask '/order?id=2026-12-28-101' > /dev/null; i=$((i + 1)); done
    echo "$begin $(cut -d ' ' -f 1 /proc/uptime)" | awk '{ printf "%.1f ms for each visitor\n", ($2 - $1) * 1000 / 300 }'
    killall shop
}
if [ "$1" = shop ]; then shop; exit; fi
for round in 1 2 3; do
    echo "without: $(actor storm 200000), $(sh run shop 2> /dev/null)"
    echo "with:    $(sensor out/storm.ndjson actor storm 200000 2> /dev/null), $(sensor out/shop.ndjson sh run shop 2> /dev/null)"
done
for file in storm shop; do
    wc -lc < out/$file.ndjson | awk -v f=$file '{ printf "%s: %d lines, %d bytes each\n", f, $1, $2 / $1 }'
    tail -1 out/$file.ndjson | grep -o '"lost":[0-9]*'
done
rm out/*.ndjson
~~~

The first number is the worst case: two threads, 200,000 opened files, and nothing else. The second is the shop with 300 visitors.

<!-- run: ./build.sh && ./vm.sh guest/cost.sh bin/kernel.o bin/sensor bin/actor bin/shop guest/town.sh -->

~~~bash
./build.sh
./vm.sh guest/cost.sh bin/kernel.o bin/sensor bin/actor bin/shop guest/town.sh
~~~

~~~text
$ ./build.sh
$ ./vm.sh guest/cost.sh bin/kernel.o bin/sensor bin/actor bin/shop guest/town.sh
without: 1858 ns for each open, 1.5 ms for each visitor
with:    3274 ns for each open, 1.4 ms for each visitor
without: 1902 ns for each open, 1.7 ms for each visitor
with:    3211 ns for each open, 1.4 ms for each visitor
without: 1847 ns for each open, 1.7 ms for each visitor
with:    3596 ns for each open, 1.5 ms for each visitor
storm: 154750 lines, 243 bytes each
"lost":45255
shop: 2758 lines, 248 bytes each
"lost":0
~~~

For the shop, you can't measure any difference. That's the number for its people. But opening a file has got a lot more expensive in the worst case, and look at the last lines: with so many events, the other half didn't keep up. In lesson 02 it did, with the same size of buffer. Since then, it writes JSON, and calculates a hash for each line. **Your better record has made your sensor weaker**, and you'd never have noticed without measuring.

How bad is that? Try it as somebody who wants to hide:

<!-- file: guest/smoke.sh -->
~~~bash
# 200 times, somebody reads the passwords. Meanwhile, two threads make as much noise as they can.
sensor out/events.ndjson sh -c '
actor storm 1000000 > /dev/null &
sleep 0.3
for i in $(seq 200); do /bin/cat /etc/shadow > /dev/null; done
wait' 2> /dev/null
echo "$(grep -c '"what":"/etc/shadow"' out/events.ndjson) of 200 seen, $(tail -1 out/events.ndjson | grep -o '"lost":[0-9]*')"
~~~

<!-- run: ./vm.sh guest/smoke.sh bin/kernel.o bin/sensor bin/actor -->

~~~bash
./vm.sh guest/smoke.sh bin/kernel.o bin/sensor bin/actor
~~~

~~~text
$ ./vm.sh guest/smoke.sh bin/kernel.o bin/sensor bin/actor
171 of 200 seen, "lost":419309
~~~

It's a smoke screen. An attacker needs no rights for it: anybody may open `/etc/passwd` a million times. Your rule `blind` would call, at least. It'd say that there's something you haven't seen, and not what.

### Step 2. Leave out what you know

A bigger buffer only makes the storm take longer. Look at the noise instead: it's the same process, opening the same file, again and again. Once is enough. So the kernel's half remembers what it has reported:

<!-- edit: kernel/src/main.rs -->
~~~rust
}

#[map]
~~~
~~~rust
}

/// Which process has opened which file, how, and in which second?
#[repr(C)]
#[derive(Clone, Copy)]
struct Opened {
    start: u64,
    file: u64, // where the kernel keeps it. Only a number for us
    second: u32,
    mode: u32,
}

#[map]
static SEEN: LruHashMap<Opened, u8> = LruHashMap::with_max_entries(65536, 0);
#[map]
~~~

<!-- edit: kernel/src/main.rs -->
~~~rust
#[unsafe(no_mangle)]
static MESSAGE_NAME: u64 = 0;
~~~
~~~rust
#[unsafe(no_mangle)]
static FILE_INODE: u64 = 0;
#[unsafe(no_mangle)]
static MESSAGE_NAME: u64 = 0;
~~~

<!-- edit: kernel/src/main.rs -->
~~~rust
#[lsm(hook = "file_open")]
pub fn open(ctx: LsmContext) -> i32 {
    let mode = unsafe { *(field(ctx.arg(0), &FILE_MODE) as *const u32) };
    report(OPEN, mode & 3, |what| unsafe { full_path(ctx.arg(0), what) })
~~~
~~~rust
/// again: has this process opened the same file in the same way, in this same second?
#[inline(always)]
fn again(file: *const u8, mode: u32) -> bool {
    let pid = (bpf_get_current_pid_tgid() >> 32) as u32;
    let start = unsafe { PROCESSES.get(&pid) }.map_or(pid as u64, |p| p.start);
    let second = (unsafe { bpf_ktime_get_boot_ns() } >> 30) as u32; // nearly: 2^30 nanoseconds. The kernel's half has no fast division
    let opened = Opened { start, file: unsafe { *(field(file, &FILE_INODE) as *const u64) }, second, mode };
    let known = unsafe { SEEN.get(&opened) }.is_some();
    if !known {
        let _ = SEEN.insert(&opened, &1, 0);
    }
    known // two threads at the same moment may both hear "no". Then there are two events, and that does no harm
}

#[lsm(hook = "file_open")]
pub fn open(ctx: LsmContext) -> i32 {
    let mode = unsafe { *(field(ctx.arg(0), &FILE_MODE) as *const u32) } & 3;
    if again(ctx.arg(0), mode) {
        return 0;
    }
    report(OPEN, mode, |what| unsafe { full_path(ctx.arg(0), what) })
~~~

<!-- edit: sensor/src/main.rs -->
~~~rust
        .override_global("FILE_MODE", &btf::place(&layout, "file", "f_mode")?, true)
~~~
~~~rust
        .override_global("FILE_MODE", &btf::place(&layout, "file", "f_mode")?, true)
        .override_global("FILE_INODE", &btf::place(&layout, "file", "f_inode")?, true)
~~~

- The map is of the kind that forgets the oldest entries. A storm of *different* files can fill it, and then you get more events, not fewer. **If in doubt, it reports.**
- The second is part of the key. So you still see that a process keeps on doing something, once in each second.
- It asks *before* `bpf_d_path`. Making the path is the expensive part.

<!-- run: ./build.sh && ./vm.sh guest/cost.sh bin/kernel.o bin/sensor bin/actor bin/shop guest/town.sh && ./vm.sh guest/smoke.sh bin/kernel.o bin/sensor bin/actor -->

~~~bash
./build.sh
./vm.sh guest/cost.sh bin/kernel.o bin/sensor bin/actor bin/shop guest/town.sh
./vm.sh guest/smoke.sh bin/kernel.o bin/sensor bin/actor
~~~

~~~text
$ ./build.sh
$ ./vm.sh guest/cost.sh bin/kernel.o bin/sensor bin/actor bin/shop guest/town.sh
without: 2413 ns for each open, 2.4 ms for each visitor
with:    2769 ns for each open, 2.1 ms for each visitor
without: 2087 ns for each open, 1.6 ms for each visitor
with:    2149 ns for each open, 1.5 ms for each visitor
without: 1956 ns for each open, 1.8 ms for each visitor
with:    2203 ns for each open, 1.7 ms for each visitor
storm: 7 lines, 213 bytes each
"lost":0
shop: 2164 lines, 247 bytes each
"lost":0
$ ./vm.sh guest/smoke.sh bin/kernel.o bin/sensor bin/actor
200 of 200 seen, "lost":0
~~~

Nothing is lost, the smoke screen is gone, and the worst case costs a fraction. You could be proud of that. Not yet.

## Break it

What did you leave out? You compare the *file*, and not its name. So think of somebody who first writes to a harmless place, moves the file, and writes again:

<!-- file: cases/slip.scene -->
~~~bash
# expect: persistence /etc/cron/slip
/srv/actor slip /tmp/harmless /etc/cron/slip
~~~

<!-- run: ./record.sh && { python3 test_rules.py || echo "exit $?"; } -->

~~~bash
./record.sh
python3 test_rules.py || echo "exit $?"
~~~

~~~text
$ ./record.sh
$ python3 test_rules.py || echo "exit $?"
slip: persistence is silent about /etc/cron/slip
exit 1
~~~

Same process, same file, same second, so the kernel's half says "I know that one". But it's now called `/etc/cron/slip`. You've made the sensor six times cheaper, and an attacker invisible.

Where does the noise come from? From *reading*. Programs write far less often, and writing is what matters most. So don't save there:

<!-- edit: kernel/src/main.rs -->
~~~rust
    if again(ctx.arg(0), mode) {
~~~
~~~rust
    if mode & 2 == 0 && again(ctx.arg(0), mode) { // writing is rare, and it matters each time
~~~

<!-- run: ./build.sh && ./record.sh && python3 test_rules.py && python3 mutate.py && ./vm.sh guest/cost.sh bin/kernel.o bin/sensor bin/actor bin/shop guest/town.sh -->

~~~bash
./build.sh
./record.sh
python3 test_rules.py
python3 mutate.py
./vm.sh guest/cost.sh bin/kernel.o bin/sensor bin/actor bin/shop guest/town.sh
~~~

~~~text
$ ./build.sh
$ ./record.sh
$ python3 test_rules.py
9 rules, 10 cases: ok
$ python3 mutate.py
15 of 15 noticed
$ ./vm.sh guest/cost.sh bin/kernel.o bin/sensor bin/actor bin/shop guest/town.sh
without: 2762 ns for each open, 2.4 ms for each visitor
with:    3271 ns for each open, 2.2 ms for each visitor
without: 3364 ns for each open, 2.4 ms for each visitor
with:    3647 ns for each open, 2.2 ms for each visitor
without: 2960 ns for each open, 3.3 ms for each visitor
with:    3331 ns for each open, 1.5 ms for each visitor
storm: 8 lines, 216 bytes each
"lost":0
shop: 2464 lines, 248 bytes each
"lost":0
~~~

The price is the same, and the case is found. It stays in `cases/` for the next person who wants to make the sensor faster.

One more number for the talk with the shop's people. You have about eight lines for each visitor, and about 250 bytes for each line. (Most of them belong to `wget`, which plays the visitor here.) With a million visitors a day, that's 2 GB each day. How long do you keep it? In many break-ins, months go by before somebody notices. **A record that you've thrown away can't answer.** Often, you keep everything for some weeks, and the starts and connections for a year.

## Check it

1. Why does the script measure "without" and "with" in turns, and not first three times one and then three times the other?
2. Couldn't the kernel's half also leave out all files below `/lib`? Every program opens some there.
3. Your sensor loses events under load. A colleague suggests that the program should wait until there's room in the buffer. What would that mean?

<details><summary>Answers</summary>

1. A machine changes while you measure: it gets warmer, caches fill up, something else begins to work. In turns, both sides get the same share of that.
2. It'd save a lot. But then nobody notices when somebody *writes* there, and a changed library is in each program that starts afterwards. If you do it, then only for reading. And add a case in which somebody writes to `/lib`.
3. The hook runs in the middle of a system call. Whoever makes enough noise could then stop the whole machine. A sensor may lose events, but it may never hold up the work. That's a decision, and there are places that decide the other way: "if we can't record it, it mustn't happen." Then the storm is an attack on the machine itself.

</details>

**Explain it:** Who pays for the kernel's half, and who for the other? Why is losing events a security problem, and not only a pity? What do you do before you make a sensor faster?

**Read.** The page of [`BPF_MAP_TYPE_RINGBUF`](https://docs.kernel.org/bpf/ringbuf.html) in the kernel's documentation, the part about why it's one buffer for all processors. Then say what a storm on one processor does to the events of the others.
