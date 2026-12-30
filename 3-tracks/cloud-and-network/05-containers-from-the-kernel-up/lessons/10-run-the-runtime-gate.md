# 10 Run the runtime gate

> Cloud and network track: Containers from the kernel up · Time: ~3 h · Builds on: 09

## The problem

You have 80 tests, and all of them pass. Kill a runtime the hard way, and start another:

~~~bash
lab/scope.sh                              # a shell with a cgroup, as in lesson 03
rb=$PWD/runbox/target/debug/rb
$rb run alpine:3.22 sleep 300 & sleep 1; kill -9 $!; sleep 1
$rb run alpine:3.22 true
ls ~/.local/share/runbox/containers | wc -l
ls -d $RB_CGROUP/box-*
~~~

~~~text
0
$RB_CGROUP/box-1880847-0
~~~

(Yours shows the whole path instead of `$RB_CGROUP`.) The container is dead, as lesson 01 promised. Its files are gone, because lesson 06 sweeps up what a killed `rb` leaves behind. But its **cgroup** is still there. No lesson looked, so no test does.

In your shell, it hardly matters: systemd removes the whole scope when you leave it. A program that runs containers for months would collect these forever, and the capstone is about to write one.

Each test was written on the day of its lesson, by somebody thinking about that lesson. The gaps are *between* them. So this lesson does three things: it closes this gap, uses the whole runtime from outside, and then checks the tests themselves.

## The mental model

~~~text
 your workspace ──▶ formatting, Clippy, 81 tests              does each part work?
                ──▶ a made-up image, from a made-up registry  do they work together?
                ──▶ 10 copies, one bug in each ──▶ must FAIL  would you notice if they didn't?
~~~

Each negative control plants a bug that a lesson warned you about:

| Control | The planted bug | What must catch it |
|---|---|---|
| Memory in the child | Allocating between `clone3` and `execve` (lesson 01) | The allocator that ends process 1 |
| Old root kept | Never letting go of the old root (02) | The list of mounts |
| Half a container killed | No `memory.oom.group` (03) | The script that must not go on |
| Links followed outside | Unpacking without `RESOLVE_IN_ROOT` (04) | The hostile layer with a link |
| Layer not compared | Not checking the digest of the plain archive (05) | The config that promises another layer |
| Layers upside down | Giving overlayfs the lowest layer first (06) | The model of what layers mean |
| Port open to everybody | Publishing on `0.0.0.0` (07) | The connection to `127.0.0.2` |
| Any kind of processor | A filter that doesn't check the machine (08) | The BPF machine in the test |
| Open files handed on | No `close_range` (09) | The careless caller |
| Dead groups kept | What you've just seen | The test you're about to write |

## The pattern

**Check from the outside, with something that shares nothing with the code.** Your tests for pulling use your own `Digest` to make the images. If `Digest` were wrong, both sides would be wrong together, and agree. The gate's registry is in Python: its own tar, its own gzip, its own SHA-256.

**Then test the tests.** A check that can't fail says nothing. The only way to know that it can is to see it fail.

## Build it

### Step 1: Close the gap

Who may remove a group? Lesson 06 answered that for files with a lock that dies with its owner. Here it's simpler, because a group's name has said whose it is since lesson 03: `box-`, the process ID of its `rb`, and a number.

<!-- edit: runbox/src/limit.rs -->
~~~rust
        let named = |e: io::Error| io::Error::new(e.kind(), format!("{}: {e}", path.display()));
        fs::create_dir(&path).map_err(named)?;
~~~

Replace it with:

~~~rust
        let named = |e: io::Error| io::Error::new(e.kind(), format!("{}: {e}", path.display()));
        sweep(parent);
        fs::create_dir(&path).map_err(named)?;
~~~

<!-- edit: runbox/src/limit.rs -->
~~~rust

/// Finds a number in a file with a name and a value on each line.
~~~

Replace it with:

~~~rust

/// Removes the groups whose `rb` was killed, and couldn't do it. A group's name says whose it is.
/// One with a living owner may be so new that nothing is in it yet, so it isn't ours to remove.
fn sweep(parent: &Path) {
    for entry in fs::read_dir(parent).into_iter().flatten().flatten() {
        let name = entry.file_name();
        let owner = name.to_str().and_then(|n| n.strip_prefix("box-"));
        let owner = owner.and_then(|n| n.split('-').next()?.parse::<u32>().ok());
        if owner.is_some_and(|pid| !Path::new(&format!("/proc/{pid}")).exists()) {
            // It fails while a process in there is still ending. Then the next one gets it.
            let _ = fs::remove_dir(entry.path());
        }
    }
}

/// Finds a number in a file with a name and a value on each line.
~~~

- **An empty group isn't always a dead one.** A living `rb` makes the group first, and starts the container a moment later. If we removed every empty group, two containers that start together could destroy each other's. So the question is whether the *owner* is alive.
- **Process IDs are used again.** If the number now belongs to some other program, we leave the group for later. That's the harmless way to be wrong.
- **It may come too early.** The kernel kills the container when `rb` dies, but that takes a few milliseconds. A group with a process in it can't be removed, so `remove_dir` fails, and the next start gets it.

That last point caught me. The first version of this gate started the next container at once, and 5 runs out of 13 found the group still there. The code was right, and the check was impatient. Now it asks the kernel: `cgroup.events` says `populated 0` when the last process is gone. **Wait for the fact, and not for a number of milliseconds.** The test does the same:

<!-- edit: runbox/tests/limit.rs -->
~~~rust

use std::fs::File;
use std::io::Write;
use std::os::fd::AsRawFd;
use std::path::PathBuf;
use std::process::{Command, Output};
~~~

Replace it with:

~~~rust

use std::fs::{self, File};
use std::io::{BufRead, BufReader, Write};
use std::os::fd::AsRawFd;
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};
~~~

<!-- edit: runbox/tests/limit.rs -->
~~~rust

/// How many groups there are with this limit. Each test that asks has a number of its own.
fn groups_with(pids: u32) -> usize {
    let limit = |group: std::fs::DirEntry| std::fs::read_to_string(group.path().join("pids.max"));
    let groups = std::fs::read_dir(cgroups()).unwrap().flatten();
    groups
        .filter_map(|g| limit(g).ok())
        .filter(|n| n.trim() == pids.to_string())
        .count()
}
~~~

Replace it with:

~~~rust

/// The groups with this limit. Each test that asks has a number of its own.
fn find_groups(pids: u32) -> Vec<PathBuf> {
    let has_it = |group: &PathBuf| {
        let limit = fs::read_to_string(group.join("pids.max"));
        limit.is_ok_and(|n| n.trim() == pids.to_string())
    };
    let groups = fs::read_dir(cgroups()).unwrap().flatten();
    groups.map(|g| g.path()).filter(has_it).collect()
}

fn groups_with(pids: u32) -> usize {
    find_groups(pids).len()
}
~~~

<!-- edit: runbox/tests/limit.rs -->
~~~rust
#[test]
fn a_limit_without_a_group_is_refused() {
~~~

Replace it with:

~~~rust
#[test]
fn the_group_of_a_killed_rb_goes_with_the_next_start() {
    let mut first = Command::new(env!("CARGO_BIN_EXE_rb"))
        .args(["run", "--pids", "79"])
        .arg(common::root())
        .args(["/bin/sh", "-c", "echo started; sleep 60"])
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut line = String::new();
    BufReader::new(first.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    assert_eq!((&line[..], groups_with(79)), ("started\n", 1));
    // Somebody else's, who is alive and hasn't started anything in it yet.
    let new = cgroups().join(format!("box-{}-new", std::process::id()));
    fs::create_dir(&new).unwrap();
    first.kill().unwrap();
    first.wait().unwrap();
    // Its container ends a moment later, and until then nobody can remove the group.
    let busy = |group: PathBuf| {
        let events = fs::read_to_string(group.join("cgroup.events"));
        events.is_ok_and(|e| e.contains("populated 1"))
    };
    let deadline = Instant::now() + Duration::from_secs(5);
    while find_groups(79).into_iter().any(busy) {
        assert!(Instant::now() < deadline, "the container lives on");
        std::thread::sleep(Duration::from_millis(1));
    }
    limited(&[], "true");
    assert_eq!(groups_with(79), 0, "the dead one's group is still there");
    fs::remove_dir(new).expect("the living one's group is gone");
}

#[test]
fn a_limit_without_a_group_is_refused() {
~~~

~~~bash
lab/scope.sh cargo test --manifest-path runbox/Cargo.toml --test limit
~~~

<!-- run: cargo build --manifest-path runbox/Cargo.toml && lab/scope.sh cargo test --manifest-path runbox/Cargo.toml --test limit -->

Comment out the line `sweep(parent);`, see the new test go red, and put it back. Then repeat the commands from the beginning. The last line is now an error, because there's nothing to list.

### Step 2: Read the battery before you run it

In the module's `gate/` directory, `registry.py` makes the images and serves them, and `battery.py` uses your `rb` like a user and like an attacker. The registry has a few bad habits: it wants a token, it sends you to another host for the layers, and it hangs up in the middle of the biggest one. Six more of its images are hostile.

The battery sees only what `rb` does: its output, its exit codes, and the files it leaves. Look at the table above again. **Two of those ten bugs can't be seen that way. Which?**

<details>
<summary>Answer</summary>

**Memory in the child**, and **any kind of processor**. I ran the battery against all ten broken copies.

The first is a deadlock that needs another thread to hold the allocator's lock at the wrong moment. Your containers would start correctly thousands of times, and then one would hang. The second only shows when a program makes a 32-bit call, and nothing in the image does.

Both have a test that *makes* the rare thing certain: an allocator that ends the process, and a BPF machine that can pretend to be another processor. That's why you need both kinds of check. The tests missed the leftover group, and the battery can't see these two.

It was four at first. The battery looked for the wrong thing after `pivot_root`, and it didn't notice when half of a container survived. Both checks were green, and I'd have believed them.

</details>

### Step 3: Run the gate

From the workspace root:

~~~bash
bash "$BLUEPRINT_ROOT/3-tracks/cloud-and-network/05-containers-from-the-kernel-up/gate/run.sh" "$PWD"
~~~

<!-- run: bash "$BLUEPRINT_ROOT/3-tracks/cloud-and-network/05-containers-from-the-kernel-up/gate/run.sh" "$PWD" -->

It takes about a minute the first time, and half of that afterwards. It gets its own cgroup scope. It downloads nothing, and it doesn't need Docker. Here's a run without the output of the 81 tests:

~~~text
== a made-up image, from a registry on this machine
ok  pulled 3 layers by digest, in 1.1 s
ok  kept the token to itself, and went on after a broken download
ok  refused 6 hostile images, and none reached a file outside
ok  stacked the layers: replaced, removed, started again, and no program that runs as you
ok  ran 8 at once from the same layers, each with changes of its own
ok  found itself alone, with 8 powers out of 41
ok  couldn't use a file that you left open, or write to a read-only volume
ok  stopped at its limits, and said which one it was
ok  answered 8 clients with 1 MB each, on a port for this machine only
ok  didn't reach what listens on 127.0.0.1 here
ok  said goodbye when it was asked to stop
ok  left nothing behind, not even when rb was killed
a container starts and ends in 32 ms, and with a network in 98 ms
== negative controls
negative control: memory in the child -> left: 99
negative control: old root kept -> no_mount_of_ours_is_left
negative control: half a container killed -> still here
negative control: links followed outside -> a_link_leads_nowhere_outside
negative control: layer not compared -> a_layer_must_be
negative control: layers upside down -> case 0
negative control: port open to everybody -> it_is_published_for_this_machine_only
negative control: any kind of processor -> a 32-bit call
negative control: open files handed on -> the secret leaked in
negative control: dead groups kept -> the dead one's group is still there
runtime gate: pass
~~~

The last line must be `runtime gate: pass`.

### Step 4: Read what it decided on

- **The digest** that `rb pull` prints must be the one that Python computed, and so must the names of all three layers.
- **The interrupted layer** must go on from the middle. If you download it again from the start, you get the right bytes and still fail.
- **The hostile images** must be refused, for the right reason. A directory outside, which they aim at, must be the same afterwards, down to the last byte.
- **Three layers** must add up: a file replaced twice, one removed, a directory started again, a name of over 200 characters, and a set-user-ID bit gone.
- **The registry is switched off** before the first container starts. Everything after that runs from your store.
- **Eight containers at once** each change the same file, and each must see only its own change. The layers must be untouched.
- **After it all**, there must be no container directory, no cgroup and no helper process. Not even after `kill -9`.

The times at the end are for you. Compare them with your own numbers from lesson 07. They aren't part of the verdict.

### Step 5: Weaken a test on purpose

In `runbox/tests/lock.rs`, at the end of `every_number_gets_the_right_answer`, delete the last `assert_eq!`, the one with `"a 32-bit call"`. Delete the constant `KILL` too, since nothing uses it now. That's what a hurried clean-up looks like: your code is still right, and all 81 tests pass. Run the gate again:

~~~text
negative control: layers upside down -> case 0
negative control: port open to everybody -> it_is_published_for_this_machine_only

running 1 test
.
test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 6 filtered out; finished in 0.01s

gate: the any kind of processor control passed; it must fail
~~~

This is one of the two bugs that the battery can't see. With that line gone, nothing in the whole workspace would notice a filter that any 32-bit program can walk around. Put both back.

### Step 6: Write down what this doesn't show

Write four or five sentences in your notes on what the gate does **not** prove. Then compare:

<details>
<summary>One answer</summary>

- **That nobody can break out.** It shows that these attacks fail. An attacker with a new hole in the kernel, in a call that we allow, isn't in the battery.
- **That it works with real images.** The made-up one has three layers and programs from your own machine. Lessons 05 to 08 pulled real ones, and that was worth doing: Redis found the bug with Ctrl-C.
- **That it works on another kernel.** It ran on yours. Which files are in `/proc`, and what overlayfs allows, changes between versions.
- **That it survives a power cut.** `kill -9` stops a program, and the kernel still writes everything to the disk.
- **Speed.** It's printed, and never judged.
- **That anybody looks after the containers.** `rb` runs one, in your terminal, and ends with it. Nothing starts it again, moves it to another machine, or replaces it with a new version while clients are connected.

</details>

The last point is the [capstone](../../06-capstone-container-orchestrator/README.md).

## Check it

- `runtime gate: pass`, with twelve `ok` lines and ten `negative control:` lines above it.
- You can name the two bugs that only a test inside the code can find, and say why.
- You can explain why an empty group may belong to somebody.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `gate: expected the lesson's code in …` | Your code differs from the lesson's where a control plants its bug. Make that line match, and run it again |
| `the … control passed; it must fail` | The test for that bug no longer catches it. Compare it with the lesson's version |
| `the … control failed without: …` | It failed for another reason, often a compile error. The output above says which |
| `Failed to connect to bus` | There's no systemd session for your user. See lesson 03 |
| `gate: slirp4netns is missing` | Install it, as in lesson 00 |
| `cargo test --offline` can't find a crate | The first build didn't finish. Run the gate again with a network connection |
| `target/gate` takes some 300 MB | The controls keep their build there, so that the next run is faster. You may delete it |

You've finished the module. Try the [exercises](../exercises.md), then answer the [self-check](../self-check.md) from memory.
