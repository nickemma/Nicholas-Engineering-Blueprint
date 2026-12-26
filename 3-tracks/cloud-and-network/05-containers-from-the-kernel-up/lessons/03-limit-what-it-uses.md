# 03 Limit what it uses

> Cloud and network track: Containers from the kernel up · Time: ~8 h · Builds on: 02, [Core 08 lesson 01](../../../../2-core/08-shipping-safely/lessons/01-a-container-is-a-process.md)

## The problem

Namespaces decide what a program can *see*. They don't stop it from using all the memory and every processor. On a machine with 50 containers, one that leaks memory takes the other 49 down with it.

Limits fix that, and bring two puzzles that people on call know well. A container ends with 137: was it out of memory, or did somebody kill it? And a service that uses half of its processor limit has terrible response times: how can that be?

## The mental model

A **cgroup** is a directory, as you saw in Core 08. Processes are in it, its files are its limits, and groups form a tree. A limit counts for everything below it.

~~~text
 user@1000.service            systemd's
 └── run-….scope              ours: systemd delegated it to us
     ├── us                   the shell, cargo, rb
     ├── box-4711-0           a container: memory.max, cpu.max, pids.max
     └── box-4712-0           another
~~~

| Limit | At the limit |
|---|---|
| **`memory.max`** | First the kernel takes back what it can, such as file contents that are also on disk. If that's not enough, it kills |
| **`cpu.max`** | Nothing dies. Everybody in the group **waits** until the next period begins |
| **`pids.max`** | `fork` fails, and the program has to cope |

`cpu.max` holds two numbers. `50000 100000` means 50 ms of processor time in each period of 100 ms: half a processor. The time is counted over all threads together, and that's the key to the second puzzle.

## The pattern

**A limit needs a witness.** When something is stopped at a limit, its exit code or its slowness won't tell you which limit it was. The kernel counts every such event, in the group's own files. Read them before you remove the group, and say what they say.

## Build it

### Step 1: Get a part of the tree

You may only make groups below one that's yours. systemd gives you one on request:

<!-- file: lab/scope.sh -->
~~~sh
#!/bin/sh
# Runs a command, or a shell, with a part of the cgroup tree that belongs to us:
#   lab/scope.sh [COMMAND ARGUMENT...]
set -eu
if [ -z "${RB_CGROUP:-}" ]; then
    # systemd manages the tree. Ask it for a place below which we may do as we like.
    RB_CGROUP=new exec systemd-run --user --scope --quiet -p Delegate=yes "$0" "$@"
fi
if [ "$RB_CGROUP" = new ]; then
    RB_CGROUP=/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)
    export RB_CGROUP
    # A group can hold processes or share out resources, not both. So we move down, into a
    # group of our own, and the containers get theirs beside it.
    mkdir "$RB_CGROUP/us"
    echo $$ > "$RB_CGROUP/us/cgroup.procs"
    echo '+cpu +memory +pids' > "$RB_CGROUP/cgroup.subtree_control"
fi
[ $# -gt 0 ] || set -- "${SHELL:-/bin/sh}"
exec "$@"
~~~

~~~bash
chmod +x lab/scope.sh
lab/scope.sh
~~~

<!-- run: chmod +x lab/scope.sh && lab/scope.sh sh -c 'ls -d $RB_CGROUP/us' -->

You're in a new shell now. **Stay in it for the rest of this lesson.** Look at your part of the tree:

~~~bash
cd $RB_CGROUP; pwd; ls -d */; cat cgroup.subtree_control; cd -
~~~

The script moved your shell into `us` for a reason. The kernel doesn't let a group have processes *and* share out resources among groups below it: how much would the processes get, next to the groups?

### Step 2: Kill something by hand

~~~bash
box=$RB_CGROUP/hand; mkdir $box
echo 32M > $box/memory.max; echo 0 > $box/memory.swap.max
sh -c "echo \$\$ > $box/cgroup.procs; head -c 100M /dev/zero | head -c -90M | wc -c"
cat $box/memory.events; rmdir $box
~~~

~~~text
0
Killed
low 0
high 0
max 218
oom 11
oom_kill 1
oom_group_kill 0
~~~

To leave out the last 90 MB of its input, the second `head` has to remember 90 MB. It was killed at 32. `oom_kill 1` is the witness: one process was killed because of this limit. A `kill -9` from anybody else doesn't count there. That's the answer to the first puzzle.

Note what *didn't* die: the shell and `wc` went on, and `wc` reported a cheerful 0.

### Step 3: Give each container a group

<!-- file: runbox/src/limit.rs -->
~~~rust
//! Limits what a container may use, and counts what it did use, with a cgroup of its own.

use std::fs::{self, File};
use std::io;
use std::os::fd::{AsFd, BorrowedFd};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, Instant};

/// `None` means no limit but the machine's.
#[derive(Clone, Default, PartialEq)]
pub struct Limits {
    pub memory: Option<u64>, // bytes
    pub cpus: Option<f64>,   // seconds of processor time in each second
    pub pids: Option<u32>,   // processes and threads
}

/// What a container has used.
#[derive(Debug)]
pub struct Usage {
    pub cpu: Duration,
    pub memory_peak: u64,
    /// Processes that were killed because the memory limit was reached.
    pub oom_killed: u64,
    /// How many times it had used up its processor time and had to wait, and for how long.
    pub throttled: u64,
    pub throttled_time: Duration,
    /// Processes it couldn't start, because it had too many.
    pub forks_refused: u64,
}

/// A cgroup. It's removed when this value is dropped, with every process still in it.
pub struct Group {
    path: PathBuf,
    directory: File,
}

/// The kernel shares out processor time anew this often, in microseconds.
const PERIOD: u64 = 100_000;

impl Group {
    pub fn new(parent: &Path, limits: &Limits) -> io::Result<Group> {
        static COUNT: AtomicU32 = AtomicU32::new(0);
        let count = COUNT.fetch_add(1, Ordering::Relaxed);
        let path = parent.join(format!("box-{}-{count}", std::process::id()));
        let named = |e: io::Error| io::Error::new(e.kind(), format!("{}: {e}", path.display()));
        fs::create_dir(&path).map_err(named)?;
        let directory = File::open(&path)?;
        let group = Group { path, directory };
        if let Some(bytes) = limits.memory {
            group.set("memory.max", bytes)?;
            // Or it would go on in swap, and slow down everybody's disk.
            group.set("memory.swap.max", 0)?;
            // If one process has to go, all go. Half a container is hard to reason about.
            group.set("memory.oom.group", 1)?;
        }
        if let Some(cpus) = limits.cpus {
            let quota = (cpus * PERIOD as f64) as u64;
            group.set("cpu.max", format!("{quota} {PERIOD}"))?;
        }
        if let Some(pids) = limits.pids {
            group.set("pids.max", pids)?;
        }
        Ok(group)
    }

    pub fn fd(&self) -> BorrowedFd<'_> {
        self.directory.as_fd()
    }

    fn set(&self, file: &str, value: impl ToString) -> io::Result<()> {
        let value = value.to_string();
        fs::write(self.path.join(file), &value)
            .map_err(|e| io::Error::new(e.kind(), format!("couldn't set {file} to {value}: {e}")))
    }

    pub fn usage(&self) -> io::Result<Usage> {
        let (cpu, memory) = (self.read("cpu.stat")?, self.read("memory.events")?);
        let peak = self.read("memory.peak")?.trim().parse();
        Ok(Usage {
            cpu: Duration::from_micros(value(&cpu, "usage_usec")),
            memory_peak: peak.map_err(io::Error::other)?,
            oom_killed: value(&memory, "oom_kill"),
            throttled: value(&cpu, "nr_throttled"),
            throttled_time: Duration::from_micros(value(&cpu, "throttled_usec")),
            forks_refused: value(&self.read("pids.events")?, "max"),
        })
    }

    fn read(&self, file: &str) -> io::Result<String> {
        fs::read_to_string(self.path.join(file))
    }
}

/// Finds a number in a file with a name and a value on each line.
fn value(file: &str, name: &str) -> u64 {
    file.lines()
        .filter_map(|line| line.split_once(' '))
        .find(|(n, _)| *n == name)
        .and_then(|(_, v)| v.parse().ok())
        .unwrap_or(0)
}

impl Drop for Group {
    fn drop(&mut self) {
        let _ = self.set("cgroup.kill", 1);
        // A killed process is gone a little later, and until then the group can't be removed.
        let deadline = Instant::now() + Duration::from_secs(2);
        while fs::remove_dir(&self.path).is_err() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(1));
        }
    }
}

/// Reads a size like 64M.
pub fn bytes(text: &str) -> Option<u64> {
    let (number, unit) = match text.strip_suffix(['K', 'M', 'G']) {
        Some(number) => (number, 1 << (10 * (1 + "KMG".find(text.chars().last()?)?))),
        None => (text, 1),
    };
    number.parse::<u64>().ok()?.checked_mul(unit)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sizes() {
        assert_eq!(bytes("4096"), Some(4096));
        assert_eq!(bytes("64K"), Some(65536));
        assert_eq!(bytes("2G"), Some(2 << 30));
        for wrong in ["", "M", "1.5G", "-1", "64MB", "99999999999G"] {
            assert_eq!(bytes(wrong), None, "{wrong}");
        }
    }
}
~~~

- **`memory.swap.max` is 0**, or the limit would limit very little. You'll take that line out later.
- **`memory.oom.group`** answers what happened to the shell above. In a container, the kernel now kills all of it or nothing.
- **`Drop` removes the group,** with whatever is still running. However `rb` leaves the function, nothing stays behind.

The new process should be in its group *from its first instruction*. If `rb` started it and then moved it, it could already have used memory, or started a process that doesn't get moved. `clone3` can do both at once:

<!-- edit: runbox/src/sys.rs -->
~~~rust

/// Starts a copy of this process in the new namespaces named by `flags`.
///
~~~

Replace it with:

~~~rust

/// Starts a copy of this process in the new namespaces named by `flags`. With a `cgroup`, an
/// open directory, it's in that group from its first instruction.
///
~~~

<!-- edit: runbox/src/sys.rs -->
~~~rust
/// calls `execve` or `_exit`, the copy must not allocate, or take any lock.
pub unsafe fn clone3(flags: c_int) -> io::Result<Side> {
    let mut pidfd: c_int = -1;
~~~

Replace it with:

~~~rust
/// calls `execve` or `_exit`, the copy must not allocate, or take any lock.
pub unsafe fn clone3(flags: c_int, cgroup: Option<BorrowedFd>) -> io::Result<Side> {
    let mut pidfd: c_int = -1;
~~~

<!-- edit: runbox/src/sys.rs -->
~~~rust
    args.exit_signal = libc::SIGCHLD as u64;
    // SAFETY: `args` is valid for its size, and the kernel writes the handle to `pidfd`.
~~~

Replace it with:

~~~rust
    args.exit_signal = libc::SIGCHLD as u64;
    if let Some(cgroup) = cgroup {
        args.flags |= libc::CLONE_INTO_CGROUP;
        args.cgroup = cgroup.as_raw_fd() as u64;
    }
    // SAFETY: `args` is valid for its size, and the kernel writes the handle to `pidfd`.
~~~

<!-- edit: runbox/src/lib.rs -->
~~~rust

pub mod root;
~~~

Replace it with:

~~~rust

pub mod limit;
pub mod root;
~~~

Now `start.rs` makes the group before the process, and reads the counts after its end. The new namespace makes the container's own group look like the root of the tree, so it can't see its neighbours:

<!-- edit: runbox/src/start.rs -->
~~~rust

use crate::root;
~~~

Replace it with:

~~~rust

use crate::limit::{Group, Limits, Usage};
use crate::root;
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
    | libc::CLONE_NEWIPC
    | libc::CLONE_NEWNET;
~~~

Replace it with:

~~~rust
    | libc::CLONE_NEWIPC
    | libc::CLONE_NEWNET
    | libc::CLONE_NEWCGROUP;
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
    pub env: Vec<String>,
}
~~~

Replace it with:

~~~rust
    pub env: Vec<String>,
    /// The part of the cgroup tree that containers may use. `None` means no group and no limits.
    pub cgroups: Option<PathBuf>,
    pub limits: Limits,
}
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
    handle: OwnedFd,
}
~~~

Replace it with:

~~~rust
    handle: OwnedFd,
    group: Option<Group>,
}

/// How it ended, and what it used.
pub struct End {
    pub status: ExitStatus,
    pub usage: Option<Usage>,
}
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
    let steps = plan(spec)?;
    let (go, mut say_go) = io::pipe()?;
    let (mut trouble, report) = io::pipe()?;
    // SAFETY: the child calls `become_program`, which doesn't allocate or lock.
    let (pid, handle) = match unsafe { sys::clone3(NAMESPACES) }? {
        Side::Child => become_program(&steps, go, say_go, report),
~~~

Replace it with:

~~~rust
    let steps = plan(spec)?;
    let group = match &spec.cgroups {
        Some(parent) => Some(Group::new(parent, &spec.limits)?),
        None if spec.limits != Limits::default() => {
            return Err(io::Error::other(
                "limits need a cgroup of our own: use lab/scope.sh",
            ));
        }
        None => None,
    };
    let (go, mut say_go) = io::pipe()?;
    let (mut trouble, report) = io::pipe()?;
    // SAFETY: the child calls `become_program`, which doesn't allocate or lock.
    let (pid, handle) = match unsafe { sys::clone3(NAMESPACES, group.as_ref().map(Group::fd)) }? {
        Side::Child => become_program(&steps, go, say_go, report),
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
    drop((go, report)); // the child has its own copies
    let running = Running { pid, handle };
    let started = map_ids(pid)
~~~

Replace it with:

~~~rust
    drop((go, report)); // the child has its own copies
    let running = Running { pid, handle, group };
    let started = map_ids(pid)
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
    /// ended `grace` later, it's killed.
    pub fn wait_or_stop(&self, mut stops: File, grace: Duration) -> io::Result<ExitStatus> {
        let mut deadline: Option<Instant> = None;
~~~

Replace it with:

~~~rust
    /// ended `grace` later, it's killed.
    pub fn wait_or_stop(&self, mut stops: File, grace: Duration) -> io::Result<End> {
        let mut deadline: Option<Instant> = None;
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
    /// Waits for the program to end.
    pub fn wait(&self) -> io::Result<ExitStatus> {
        let mut status = 0;
~~~

Replace it with:

~~~rust
    /// Waits for the program to end.
    pub fn wait(&self) -> io::Result<End> {
        let mut status = 0;
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
            if unsafe { libc::waitpid(self.pid, &raw mut status, 0) } != -1 {
                return Ok(ExitStatus::from_raw(status));
            }
~~~

Replace it with:

~~~rust
            if unsafe { libc::waitpid(self.pid, &raw mut status, 0) } != -1 {
                return Ok(End {
                    status: ExitStatus::from_raw(status),
                    usage: self.group.as_ref().map(Group::usage).transpose()?,
                });
            }
~~~

Show the container its group, read-only. Some languages read their limits there: Go, since 1.25, uses it to decide how many threads to run at once.

<!-- edit: runbox/src/root.rs -->
~~~rust
        mount(c"sysfs", c"/sys", c"sysfs", safe | MS_RDONLY, c""),
        Step::Directory(c"/dev"),
~~~

Replace it with:

~~~rust
        mount(c"sysfs", c"/sys", c"sysfs", safe | MS_RDONLY, c""),
        // It shows the container's own group, limits included. Some languages look there.
        mount(
            c"cgroup2",
            c"/sys/fs/cgroup",
            c"cgroup2",
            safe | MS_RDONLY,
            c"",
        ),
        Step::Directory(c"/dev"),
~~~

And `rb` gets options:

<!-- file: runbox/src/main.rs -->
~~~rust
//! rb: run a program in a container.

use std::env;
use std::io;
use std::process::exit;
use std::time::Duration;

use runbox::limit::{Limits, Usage, bytes};
use runbox::start::{End, Spec, exit_code, start};
use runbox::sys;

/// How long a program has to end by itself after it's asked to.
const GRACE: Duration = Duration::from_secs(10);

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    let Some((spec, show_usage)) = parse(&args) else {
        eprintln!(
            "usage: rb run [--memory SIZE] [--cpus N] [--pids N] [--usage] ROOT PROGRAM [ARGUMENT...]"
        );
        exit(2)
    };
    match run(&spec) {
        Ok(end) => {
            if let Some(usage) = &end.usage {
                explain(usage, &spec.limits, show_usage);
            }
            exit(exit_code(end.status))
        }
        Err(e) => {
            eprintln!("rb: {e}");
            exit(125) // not a code of the program's
        }
    }
}

fn parse(args: &[String]) -> Option<(Spec, bool)> {
    let mut args = args.iter();
    let (mut limits, mut show_usage) = (Limits::default(), false);
    if args.next()? != "run" {
        return None;
    }
    let root = loop {
        match args.next()?.as_str() {
            "--memory" => limits.memory = Some(bytes(args.next()?)?),
            "--cpus" => limits.cpus = Some(args.next()?.parse().ok().filter(|n| *n >= 0.01)?),
            "--pids" => limits.pids = Some(args.next()?.parse().ok()?),
            "--usage" => show_usage = true,
            option if option.starts_with("--") => return None,
            root => break root,
        }
    };
    let command: Vec<String> = args.cloned().collect();
    if command.is_empty() {
        return None;
    }
    let spec = Spec {
        root: root.into(),
        command,
        hostname: "box".into(),
        env: vec!["PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin".into()],
        cgroups: env::var_os("RB_CGROUP").map(Into::into),
        limits,
    };
    Some((spec, show_usage))
}

fn run(spec: &Spec) -> io::Result<End> {
    // Before the start, or a signal could come too early to be passed on.
    let stops = sys::catch(&[libc::SIGTERM, libc::SIGINT])?;
    start(spec)?.wait_or_stop(stops, GRACE)
}

/// Says what the exit code can't.
fn explain(usage: &Usage, limits: &Limits, everything: bool) {
    const MB: f64 = 1048576.0;
    if let (1.., Some(memory)) = (usage.oom_killed, limits.memory) {
        eprintln!(
            "rb: killed: it needed more than its {} MB of memory",
            memory as f64 / MB
        );
    }
    if everything {
        let Usage {
            cpu,
            memory_peak,
            throttled,
            throttled_time,
            forks_refused,
            ..
        } = usage;
        eprintln!(
            "rb: {cpu:.2?} of processor time, {:.1} MB of memory at most",
            *memory_peak as f64 / MB
        );
        eprintln!(
            "rb: made to wait {throttled} times, for {throttled_time:.2?}; {forks_refused} forks refused"
        );
    }
}
~~~

### Step 4: Memory

~~~bash
cargo build --manifest-path runbox/Cargo.toml
rb=$PWD/runbox/target/debug/rb
$rb run --memory 32M rootfs /bin/sh -c 'head -c 100M /dev/zero | head -c -90M > /dev/null; echo still here'; echo "exit $?"
$rb run --memory 32M rootfs /bin/sh -c 'exit 137'; echo "exit $?"
~~~

<!-- run: cargo build --manifest-path runbox/Cargo.toml && lab/scope.sh runbox/target/debug/rb run --memory 32M rootfs /bin/sh -c 'head -c 100M /dev/zero | head -c -90M > /dev/null; echo still here' 2>&1 | grep 'needed more than its 32 MB' -->

~~~text
rb: killed: it needed more than its 32 MB of memory
exit 137
exit 137
~~~

The same exit code twice, and only one of them was about memory. Kubernetes shows the same difference as `OOMKilled`, and reads it from the same place.

Now write a file of 500 MB and read it back, with the same limit. Will that be killed too?

~~~bash
$rb run --memory 32M --usage rootfs /bin/sh -c 'head -c 500M /dev/zero > /tmp/big; cat /tmp/big > /dev/null; echo done
  grep -E "^(anon|file) " /sys/fs/cgroup/memory.stat; cat /sys/fs/cgroup/memory.current'
rm rootfs/tmp/big
~~~

~~~text
done
anon 249856
file 30756864
32964608
rb: 1.20s of processor time, 32.0 MB of memory at most
rb: made to wait 0 times, for 0.00ns; 0 forks refused
~~~

It isn't, although `memory.current` is as good as at the limit. Nearly all of it is `file`: contents of files that the kernel keeps in case somebody needs them again. It can drop those at any time. `anon` is what the program itself holds, and only that counts against its life.

So **a container close to its memory limit isn't necessarily in trouble.** Look at `anon`, or at whether `memory.events` moves.

There's one catch. What a program *wrote* can only be dropped once it's on the disk. An early version of this lesson's test wrote 100 MB, and with other programs keeping the disk busy, 1 run in 78 was killed. If a container dies while it writes big files, suspect a slow disk.

### Step 5: Processor time

This is the second puzzle, as a program. Requests arrive at random, six a second on average, and each needs 80 ms of processor time. That's 0.48 processors on average.

<!-- file: runbox/examples/burst.rs -->
~~~rust
//! A service in miniature. Requests arrive at random, six a second on average. Each needs
//! 80 ms of processor time, split evenly over some threads: burst THREADS REQUESTS

use std::thread;
use std::time::{Duration, Instant};

const WORK: Duration = Duration::from_millis(80);
const PER_SECOND: f64 = 6.0;

fn main() {
    let args: Vec<usize> = std::env::args()
        .skip(1)
        .map(|a| a.parse().unwrap())
        .collect();
    let [threads, requests] = args[..] else {
        panic!("burst THREADS REQUESTS")
    };
    let begin = Instant::now();
    let (mut random, mut arrival) = (1u64, Duration::ZERO);
    let mut running = Vec::new();
    for _ in 0..requests {
        // The same "random" numbers in every run, so that runs can be compared.
        random = random
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        let uniform = ((random >> 33) as f64 + 1.0) / (1u64 << 31) as f64;
        arrival += Duration::from_secs_f64(-uniform.min(1.0).ln() / PER_SECOND);
        thread::sleep((begin + arrival).saturating_duration_since(Instant::now()));
        let due = begin + arrival;
        running.push(thread::spawn(move || {
            thread::scope(|s| {
                for _ in 0..threads {
                    s.spawn(|| work(WORK / threads as u32));
                }
            });
            due.elapsed()
        }));
    }
    let mut took: Vec<Duration> = running.into_iter().map(|r| r.join().unwrap()).collect();
    took.sort();
    let ms = |p: f64| took[((took.len() - 1) as f64 * p) as usize].as_secs_f64() * 1000.0;
    println!(
        "{threads} threads: median {:.0} ms, p90 {:.0} ms, p99 {:.0} ms",
        ms(0.5),
        ms(0.9),
        ms(0.99)
    );
}

/// Uses up processor time, however long that takes on the clock.
fn work(amount: Duration) {
    while processor_time() < amount {
        std::hint::spin_loop();
    }
}

/// What this thread has used since it started.
fn processor_time() -> Duration {
    let mut time = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    // SAFETY: the kernel writes one timespec.
    unsafe { libc::clock_gettime(libc::CLOCK_THREAD_CPUTIME_ID, &raw mut time) };
    Duration::new(time.tv_sec as u64, time.tv_nsec as u32)
}
~~~

A small change lets `rootfs.sh` take a program by its path:

<!-- edit: lab/rootfs.sh -->
~~~sh
    program=$(which "$name")
    cp -L "$program" "$root/bin/$name"
    # ldd lists the libraries a program needs, each with the path where it looks for it.
~~~

Replace it with:

~~~sh
    program=$(which "$name")
    cp -L "$program" "$root/bin/${name##*/}"
    # ldd lists the libraries a program needs, each with the path where it looks for it.
~~~

~~~bash
cargo build --release --manifest-path runbox/Cargo.toml --examples
lab/rootfs.sh rootfs $PWD/runbox/target/release/examples/burst
$rb run --usage rootfs /bin/burst 8 120
$rb run --usage --cpus 1 rootfs /bin/burst 8 120
$rb run --usage --cpus 2 rootfs /bin/burst 8 120
~~~

<!-- run: cargo build --release --manifest-path runbox/Cargo.toml --examples && lab/rootfs.sh rootfs $PWD/runbox/target/release/examples/burst && lab/scope.sh runbox/target/debug/rb run --usage --cpus 1 rootfs /bin/burst 8 5 -->

Each run takes 20 seconds. Before you start the second one, write down what you expect. The limit is twice what the program needs.

~~~text
limit none
8 threads: median 11 ms, p90 12 ms, p99 16 ms
rb: 9.83s of processor time, 4.5 MB of memory at most
rb: made to wait 0 times, for 0.00ns; 0 forks refused
limit 1
8 threads: median 12 ms, p90 166 ms, p99 209 ms
rb: 9.84s of processor time, 4.8 MB of memory at most
rb: made to wait 39 times, for 16.25s; 0 forks refused
limit 2
8 threads: median 11 ms, p90 14 ms, p99 66 ms
rb: 9.86s of processor time, 4.7 MB of memory at most
rb: made to wait 5 times, for 1.87s; 0 forks refused
~~~

The median hardly moves. **p99 goes from 16 to 209 ms**, and the program used the same 9.8 seconds of processor time in 20 seconds, half of its limit. Why?

<details>
<summary>Answer</summary>

One request takes 80 ms of processor time. With 8 threads, that's over in about 10 ms. When a second request arrives in the same period of 100 ms, both together need 160 ms, but there are only 100. The budget is gone after some 12 ms, and all 8 threads stand still for the remaining 88.

The average over 20 seconds says nothing about a period of 100 ms. `made to wait 39 times` does. (The 16 seconds are added up over all the processors where threads were waiting.)

</details>

Did the threads cause it? Try `burst 1 120`, with and without the limit. On the reference machine, the median was 81 ms both times, and p99 went from 81 to 212 ms. One thread at a time can't use up the budget, but two overlapping requests can. More threads don't make the wait longer. They make it more surprising, because everything else is so quick.

So fewer threads aren't the cure. What helps is a higher limit, as in the third run, or no processor limit at all, and *shares* instead. A share (`cpu.weight`) only counts when there's a shortage, and lets a container use what nobody else wants. A memory limit is different. You always want one, because memory that's taken can't be shared a moment later.

### Step 6: Test it

<!-- file: runbox/tests/limit.rs -->
~~~rust
//! What happens at each limit. These need a cgroup to work in: lab/scope.sh cargo test

mod common;

use std::fs::File;
use std::io::Write;
use std::os::fd::AsRawFd;
use std::path::PathBuf;
use std::process::{Command, Output};

use runbox::limit::Limits;
use runbox::start::{Spec, start};

fn cgroups() -> PathBuf {
    std::env::var_os("RB_CGROUP")
        .expect("run the tests with lab/scope.sh")
        .into()
}

/// Runs a script with options for `rb`.
fn limited(options: &[&str], script: &str) -> Output {
    cgroups();
    Command::new(env!("CARGO_BIN_EXE_rb"))
        .arg("run")
        .args(options)
        .arg(common::root())
        .args(["/bin/sh", "-c", script])
        .output()
        .unwrap()
}

fn text(bytes: &[u8]) -> &str {
    std::str::from_utf8(bytes).unwrap()
}

#[test]
fn its_group_is_the_only_one_it_sees() {
    let out = limited(
        &[],
        "cat /proc/self/cgroup; touch /sys/fs/cgroup/x 2>&1 | grep -o Read-only",
    );
    assert_eq!(text(&out.stdout), "0::/\nRead-only\n");
}

#[test]
fn the_kernel_got_every_limit() {
    let options = ["--memory", "32M", "--cpus", "0.5", "--pids", "20"];
    let out = limited(
        &options,
        "cd /sys/fs/cgroup; cat memory.max memory.swap.max cpu.max pids.max",
    );
    assert_eq!(text(&out.stdout), "33554432\n0\n50000 100000\n20\n");
}

#[test]
fn too_much_memory_ends_all_of_it_and_says_so() {
    // To leave out the last 90 MB, the second `head` has to remember 90 MB. Only that one is
    // too big, but the shell has to go with it.
    let greedy = "head -c 100M /dev/zero | head -c -90M > /dev/null; echo still here";
    // Even without our rule, the kernel sometimes ends the shell too. Three times in a row is no
    // accident.
    for _ in 0..3 {
        let out = limited(&["--memory", "32M"], greedy);
        assert_eq!((out.status.code(), text(&out.stdout)), (Some(137), ""));
        assert_eq!(
            text(&out.stderr),
            "rb: killed: it needed more than its 32 MB of memory\n"
        );
    }
}

#[test]
fn another_137_is_not_blamed_on_memory() {
    let out = limited(&["--memory", "32M"], "exit 137");
    assert_eq!((out.status.code(), text(&out.stderr)), (Some(137), ""));
}

#[test]
fn files_it_has_read_make_room_again() {
    let mut big = File::create(common::root().join("tmp/big")).unwrap();
    big.write_all(&vec![1; 100 << 20]).unwrap();
    big.sync_all().unwrap();
    // The kernel still has it all in memory, on our account. Make it forget.
    // SAFETY: the descriptor is open, and this only changes what's cached.
    let forgot = unsafe { libc::posix_fadvise(big.as_raw_fd(), 0, 0, libc::POSIX_FADV_DONTNEED) };
    assert_eq!(forgot, 0);
    let read = "cat /tmp/big > /dev/null && cat /sys/fs/cgroup/memory.peak";
    let out = limited(&["--memory", "32M"], read);
    assert_eq!(text(&out.stderr), "");
    let peak: u64 = text(&out.stdout).trim().parse().unwrap();
    assert!(
        peak > 30 << 20,
        "it only used {peak} bytes, so this showed nothing"
    );
}

#[test]
fn too_much_processor_time_only_makes_it_wait() {
    let count = "i=0; while [ $i -lt 100000 ]; do i=$((i+1)); done";
    let out = limited(&["--cpus", "0.1", "--usage"], count);
    assert!(out.status.success());
    let usage = text(&out.stderr);
    assert!(
        usage.contains("made to wait") && !usage.contains("made to wait 0 times"),
        "{usage}"
    );
}

#[test]
fn one_process_too_many_is_refused() {
    let out = limited(
        &["--pids", "3", "--usage"],
        "sleep 9 & sleep 9 & sleep 9 & echo not reached",
    );
    assert!(text(&out.stderr).contains("Cannot fork"), "{out:?}");
    assert!(text(&out.stderr).contains("1 forks refused"), "{out:?}");
}

/// How many groups there are with this limit. Each test that asks has a number of its own.
fn groups_with(pids: u32) -> usize {
    let limit = |group: std::fs::DirEntry| std::fs::read_to_string(group.path().join("pids.max"));
    let groups = std::fs::read_dir(cgroups()).unwrap().flatten();
    groups
        .filter_map(|g| limit(g).ok())
        .filter(|n| n.trim() == pids.to_string())
        .count()
}

#[test]
fn nothing_is_left_behind() {
    assert!(
        limited(&["--pids", "77"], "sleep 60 & exit 0")
            .status
            .success()
    );
    assert_eq!(groups_with(77), 0);
}

#[test]
fn letting_go_of_a_container_ends_it() {
    let spec = Spec {
        root: common::root().into(),
        command: vec!["/bin/sleep".into(), "60".into()],
        hostname: "box".into(),
        env: vec![],
        cgroups: Some(cgroups()),
        limits: Limits {
            pids: Some(78),
            ..Limits::default()
        },
    };
    let running = start(&spec).unwrap();
    assert_eq!(groups_with(78), 1);
    drop(running);
    assert_eq!(groups_with(78), 0);
}

#[test]
fn a_limit_without_a_group_is_refused() {
    let mut rb = Command::new(env!("CARGO_BIN_EXE_rb"));
    let out = rb
        .env_remove("RB_CGROUP")
        .args(["run", "--pids", "9"])
        .arg(common::root())
        .arg("/bin/true")
        .output();
    let out = out.unwrap();
    assert_eq!(out.status.code(), Some(125));
    assert_eq!(
        text(&out.stderr),
        "rb: limits need a cgroup of our own: use lab/scope.sh\n"
    );
}
~~~

Small changes to the older tests:

<!-- edit: runbox/tests/common/mod.rs -->
~~~rust
//! What the tests share: a root file system, and a way to run things in it.
~~~

Replace it with:

~~~rust
//! What the tests share: a root file system, and a way to run things in it.
#![allow(dead_code)] // each test program uses only some of it
~~~

<!-- edit: runbox/tests/start.rs -->
~~~rust

use runbox::start::{Spec, exit_code, start};
~~~

Replace it with:

~~~rust

use runbox::limit::Limits;
use runbox::start::{Spec, exit_code, start};
~~~

<!-- edit: runbox/tests/start.rs -->
~~~rust
        env: vec![],
    };
    let running = start(&spec).unwrap();
    assert_eq!(exit_code(running.wait().unwrap()), 0);
    spec.command = vec!["/no/such/program".into()];
~~~

Replace it with:

~~~rust
        env: vec![],
        cgroups: None,
        limits: Limits::default(),
    };
    let running = start(&spec).unwrap();
    assert_eq!(exit_code(running.wait().unwrap().status), 0);
    spec.command = vec!["/no/such/program".into()];
~~~

<!-- edit: runbox/tests/root.rs -->
~~~rust
    let devices = ["null", "zero", "full", "random", "urandom", "tty"].map(|d| format!("/dev/{d}"));
    let mut expected = vec!["/", "/proc", "/sys", "/dev"];
    expected.extend(devices.iter().map(String::as_str));
~~~

Replace it with:

~~~rust
    let devices = ["null", "zero", "full", "random", "urandom", "tty"].map(|d| format!("/dev/{d}"));
    let mut expected = vec!["/", "/proc", "/sys", "/sys/fs/cgroup", "/dev"];
    expected.extend(devices.iter().map(String::as_str));
~~~

~~~bash
cargo test --manifest-path runbox/Cargo.toml
~~~

<!-- run: cargo fmt --manifest-path runbox/Cargo.toml --check && cargo clippy --quiet --manifest-path runbox/Cargo.toml --all-targets -- -D warnings && lab/scope.sh cargo test --manifest-path runbox/Cargo.toml -->

27 tests pass. In a shell without `lab/scope.sh`, those in `limit.rs` tell you to use it.

`too_much_memory_ends_all_of_it_and_says_so` took three attempts, and the first two are worth knowing. The first filled `/dev/shm`. That passed even without `memory.oom.group`: files there outlive the process that wrote them, so the kernel killed one process after another until none was left. The second read from `/dev/zero` without an end. When the swap limit was missing, the test ate the machine's memory instead of failing. **A test has to fail well, too.**

## Break it

**Forget about swap.** Take out the line that sets `memory.swap.max`, build, and run the greedy command again, with `--usage`:

~~~text
still here
rb: 1.02s of processor time, 32.0 MB of memory at most
rb: made to wait 0 times, for 0.00ns; 0 forks refused
~~~

It needed 90 MB, had a limit of 32, and got through. The kernel moved the rest to swap, on the disk. `memory.max` was never exceeded, and `at most 32.0 MB` is even true. On a busy machine, that container now slows down the disk for everyone. (If your machine has no swap, nothing changes. See `swapon --show`.)

**Kill only half.** Put it back, and take out `memory.oom.group` instead:

~~~text
Killed
still here
rb: killed: it needed more than its 32 MB of memory
exit 0
~~~

`exit 0`. The part that did the work is dead, the shell carried on, and whoever looks at the exit code sees success. This is what happens in production when a program starts helpers: one of them disappears, and the container looks healthy.

Put the line back, and run the tests.

## What it can't do yet

~~~bash
$rb run --memory 32M --cpus 1 rootfs /bin/sh -c 'head -1 /proc/meminfo; grep -c ^processor /proc/cpuinfo
  cat /sys/fs/cgroup/memory.max /sys/fs/cgroup/cpu.max'
~~~

~~~text
MemTotal:        7776128 kB
16
33554432
100000 100000
~~~

`/proc` still describes the whole machine. A program that sizes its cache or its thread pool from there gets it wrong by a factor of more than 200 here. Docker has the same problem. The limits are correct in `/sys/fs/cgroup`, for programs that know to look.

You also can't limit the disk. systemd gave us `cpu`, `memory` and `pids`, but not `io`. That one is for root to hand out.

## Check it

- Both containers that end with 137 are told apart.
- 27 tests pass in the shell from `lab/scope.sh`.
- You can explain to somebody how a service at half of its limit can still be throttled, with the numbers 80, 100 and 8.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `limits need a cgroup of our own: use lab/scope.sh` | You're in a shell that isn't in the scope |
| `Failed to connect to bus` from `lab/scope.sh` | There's no systemd session for your user. Log in directly, not with `su`. On WSL, turn systemd on in `/etc/wsl.conf` |
| `couldn't set memory.max to …: Permission denied` | The controller isn't switched on for groups below. Look at `cgroup.subtree_control` in `$RB_CGROUP` |
| `echo: write error: Device or resource busy` in the script | A process is still in the scope itself, beside `us` |
| p99 is bad even without a limit | Something else is using the processors. Compare with an idle machine |

Next: [Unpack a layer you don't trust](04-unpack-a-layer-you-dont-trust.md).

Read more: the kernel's [cgroup v2 guide](https://docs.kernel.org/admin-guide/cgroup-v2.html). Its sections on `memory` and `cpu` list every file used here.
