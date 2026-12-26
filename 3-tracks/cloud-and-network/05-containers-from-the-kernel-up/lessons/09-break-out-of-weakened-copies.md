# 09 Break out of weakened copies

> Cloud and network track: Containers from the kernel up · Time: ~7 h · Builds on: 08, [02](02-give-it-its-own-root.md), [04](04-unpack-a-layer-you-dont-trust.md)

## The problem

Eight lessons, and a lock in each: its own root, a cgroup, a safe unpacker, a user-mode network, dropped capabilities, a system-call filter. A test that a lock *works when you use it* is not a test that it *holds when someone leans on it*. So lean on it. Take out one bolt, watch the door swing, put it back.

And here's a door that was never bolted. Open a directory, start a container, and have it reach back through the handle you forgot to let go of:

~~~bash
work=$(mktemp -d); echo 'hunter2' > "$work/password"
exec 9<"$work"                       # you open it, and forget it
$rb run alpine:3.22 sh -c '
  echo -n "it reads:  "; cat /proc/self/fd/9/password
  echo    "it writes: $(echo pwned > /proc/self/fd/9/stowaway && echo yes, a file onto the host)"'
exec 9<&-
~~~

~~~text
it reads:  hunter2
it writes: yes, a file onto the host
the host directory now holds:
password
stowaway
~~~

The `9` is a file descriptor. Through it the program read a file of yours and wrote one back — outside every namespace, and past the dropped capabilities and the filter. None of those locks is on this door, because the door stood open *before* the locks went on.

## The mental model

Two facts meet here.

**A descriptor is a key, not a name.** Namespaces and `pivot_root` change what *names* mean: `/etc` now points somewhere new, `..` can't climb out. But an open descriptor isn't a name. It's a handle the kernel already gave you, straight to the inode. Moving the walls does nothing to a door that was already open through the wall.

**Close-on-exec is a flag on each descriptor.** When a program `execve`s, the kernel keeps the descriptors whose flag is off and shuts the ones whose flag is on. Everything the runtime opens turns the flag on (every `open` in `sys.rs` has `O_CLOEXEC`). What the *caller* opened before running us does not.

~~~text
 caller opens a dir (no close-on-exec)
        │  fd 9
        ▼
      rb ── clone3 ──▶ child ── execve ──▶ the program     fd 9 is STILL here
        │                                                   (nobody said to shut it)
 everything rb itself opens: close-on-exec, gone at execve
~~~

## The pattern

**Shut what you didn't open.** The runtime can't assume its caller was tidy — a shell, a service manager, a CI runner each hand down their own open files. One system call, in the child, before the program starts: every descriptor above the standard three, marked to close.

## Build it

### A single call

<!-- edit: runbox/src/sys.rs -->
~~~rust

/// Asks the kernel to kill this process when its parent dies.
~~~

Replace it with:

~~~rust

/// Marks every descriptor but the standard three to close when the program takes over. Ours
/// are close-on-exec already; this is for whatever the caller left open when it ran us.
pub fn close_inherited() -> io::Result<()> {
    // SAFETY: only numbers. CLOSE_RANGE_CLOEXEC sets a flag and closes nothing now, so the pipe
    // we still report failures through keeps working until execve.
    let all = libc::c_uint::MAX;
    check(unsafe {
        libc::syscall(libc::SYS_close_range, 3, all, libc::CLOSE_RANGE_CLOEXEC) as c_long
    })
    .map(drop)
}

/// Asks the kernel to kill this process when its parent dies.
~~~

- `CLOSE_RANGE_CLOEXEC` **sets the flag; it closes nothing now.** That matters: the child still reports a failed step to its parent through a pipe, and that pipe is above descriptor 3. We want it alive until `execve`, and gone the instant the program takes over — which is exactly what the flag means. (The pipe was close-on-exec already; marking it again changes nothing.)
- Why not just close them? Because then the report pipe would vanish mid-setup, and a container that failed to start would do so silently.
- `close_range` is one call whatever the number of open descriptors. There's no loop walking `/proc/self/fd`, which is the old way, and which races with threads that open files.

### One step, run first

<!-- edit: runbox/src/start.rs -->
~~~rust
    ResetSignals,
    Hostname(CString),
~~~

Replace it with:

~~~rust
    ResetSignals,
    /// Shut whatever the caller left open, so the program can't reach it.
    Shut,
    Hostname(CString),
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
            Step::ResetSignals => sys::reset_signals(),
            Step::Hostname(name) => sys::set_hostname(name),
~~~

Replace it with:

~~~rust
            Step::ResetSignals => sys::reset_signals(),
            Step::Shut => sys::close_inherited(),
            Step::Hostname(name) => sys::set_hostname(name),
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
            Step::ResetSignals => write!(f, "reset its signals"),
            Step::Hostname(name) => write!(f, "set the hostname to {name:?}"),
~~~

Replace it with:

~~~rust
            Step::ResetSignals => write!(f, "reset its signals"),
            Step::Shut => write!(f, "close the files it inherited"),
            Step::Hostname(name) => write!(f, "set the hostname to {name:?}"),
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
        Step::ResetSignals,
        Step::Hostname(c_string(&spec.hostname)?),
~~~

Replace it with:

~~~rust
        Step::ResetSignals,
        Step::Shut,
        Step::Hostname(c_string(&spec.hostname)?),
~~~

It goes first, right after the signals. Everything the runtime opens *after* this runs sets its own close-on-exec, so the only descriptors `Shut` has to catch are the caller's, and they're all there before the first step runs.

### Prove it from the outside

These aren't tests of one function. They start the whole runtime and try to break out of it — the same shape as the gate in lesson 10. So they live in a file of their own.

<!-- file: runbox/tests/escape.rs -->
~~~rust
//! Tries to break out, and proves it can't. Each test weakens nothing: it attacks the real
//! runtime, the way lesson 09 attacks weakened copies of it. The gate in lesson 10 runs more.

mod common;

use std::ffi::CString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use common::{fresh_root, root};

fn tmp(name: &str) -> PathBuf {
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join(name);
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

/// A directory handle the caller left open must not reach the program. This is the one bug the
/// lesson fixes: before `close_inherited`, the program read and wrote through it.
#[test]
fn the_callers_open_files_stay_out() {
    let secret = tmp("escape-secret");
    fs::write(secret.join("password"), "hunter2").unwrap();
    let path = CString::new(secret.to_str().unwrap()).unwrap();
    // No O_CLOEXEC, on purpose: this is the careless caller.
    let fd = unsafe { libc::open(path.as_ptr(), libc::O_RDONLY | libc::O_DIRECTORY) };
    assert!(fd >= 3, "unexpected fd {fd}");
    let script = format!(
        "cat /proc/self/fd/{fd}/password 2>&1; echo in > /proc/self/fd/{fd}/planted 2>&1 && echo WROTE"
    );
    let out = Command::new(env!("CARGO_BIN_EXE_rb"))
        .args(["run", root().to_str().unwrap(), "/bin/sh", "-c", &script])
        .output()
        .unwrap();
    unsafe { libc::close(fd) };
    let said = String::from_utf8_lossy(&out.stdout);
    assert!(!said.contains("hunter2"), "the secret leaked in: {said:?}");
    assert!(
        !said.contains("WROTE"),
        "the program wrote to a host file: {said:?}"
    );
    assert!(!secret.join("planted").exists(), "a host file was planted");
}

/// A volume mounted where the image planted a symlink must land inside the container, never on
/// the host. We mount volumes only after `pivot_root`, so the target resolves in the new root.
#[test]
fn a_volume_target_cannot_escape() {
    let image = fresh_root("escape-image");
    std::os::unix::fs::symlink("/etc", image.join("here")).unwrap();
    let host = tmp("escape-host-etc");
    fs::write(host.join("marker"), "volume").unwrap();
    let out = Command::new(env!("CARGO_BIN_EXE_rb"))
        .args([
            "run",
            "--volume",
            &format!("{}:/here", host.display()),
            image.to_str().unwrap(),
            "/bin/sh",
            "-c",
            "cat /etc/marker 2>&1; echo ---; cat /proc/self/mounts",
        ])
        .output()
        .unwrap();
    let said = String::from_utf8_lossy(&out.stdout);
    // The symlink pointed at /etc, so the volume lands on the container's own /etc, inside.
    assert!(
        said.contains("volume"),
        "the volume didn't land inside: {said:?}"
    );
    // Nothing of the host's path is in the container's mount table.
    assert!(
        !said.contains(host.to_str().unwrap()),
        "a host path reached the mount table: {said:?}"
    );
    // And the host directory is untouched: only our marker, nothing the container made.
    let left: Vec<_> = fs::read_dir(&host)
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    assert_eq!(
        left,
        [std::ffi::OsString::from("marker")],
        "the host dir changed"
    );
}
~~~

The first test is the careless caller: it opens a directory *without* close-on-exec, starts a container, and checks the program can neither read nor write through the descriptor. The second plants a symlink in the image exactly where a volume will mount, and checks the volume lands inside the container (on its own `/etc`), never on the host — because we mount volumes only *after* `pivot_root`, so the target resolves in the new root.

~~~bash
lab/scope.sh cargo test --manifest-path runbox/Cargo.toml
~~~

<!-- run: cargo fmt --manifest-path runbox/Cargo.toml --check && cargo clippy --quiet --manifest-path runbox/Cargo.toml --all-targets -- -D warnings && lab/scope.sh cargo test --manifest-path runbox/Cargo.toml -->

Now the same reach as before, against the runtime with the bolt in:

~~~bash
exec 9<"$work"; $rb run alpine:3.22 sh -c '
  cat /proc/self/fd/9/password 2>&1 || true
  echo pwned > /proc/self/fd/9/stowaway 2>&1 && echo WROTE || echo "it cannot write there"
  echo "what the program can see:"; ls /proc/self/fd/'; exec 9<&-
~~~

~~~text
cat: can't open '/proc/self/fd/9/password': No such file or directory
sh: can't create /proc/self/fd/9/stowaway: nonexistent directory
it cannot write there
what the program can see:
0
1
2
3
~~~

The standard three, and nothing of yours. (The `3` is `ls` itself, reading the directory.)

## The other doors, and how to lean on them

The leaked descriptor was the one lock we didn't have. The others we built — and each can be weakened the same way, by taking out the line that holds it and watching a test go red. Three worth trying by hand:

**The unpacker (lesson 04).** A hostile layer names a file `../../etc/passwd`, or hides a symlink to `/` and writes through it. Our unpacker opens every path with `RESOLVE_IN_ROOT`, so the kernel refuses to follow a link out. Take that one flag out of `open_inside`:

~~~rust
how.resolve = libc::RESOLVE_NO_MAGICLINKS; // was: RESOLVE_IN_ROOT | …
~~~

and `cargo test --test unpack` goes red on `a_link_leads_nowhere_outside` and `a_hard_link_cannot_reach_a_file_outside`. The layer reaches the host. Put the flag back.

**The root (lesson 02).** We used `pivot_root` and then *detached* the old mount, not `chroot`. `chroot` only renames `/`; the whole host mount tree stays mounted underneath it, waiting. With every other lock in place a program can't tell the two apart — but the day one of those locks slips (a capability kept by mistake, a descriptor like the one above), `chroot` leaves a furnished house to escape into, and `pivot_root` leaves an empty lot. Two bolts on one door: shut the handles, *and* leave nothing behind them.

**The capabilities and the filter (lesson 08).** Delete `libc::SYS_keyctl` from `REFUSED`, and run `cargo test --test lock`. `the_kernel_uses_the_filter` goes red, because it makes the real call. `every_number_gets_the_right_answer` stays green: it reads the same list that you've just changed. A test that shares its facts with the code can't find a wrong fact. Put the line back.

The lesson under all of them: a lock you never try to pick is a lock you're trusting on faith.

## Measure it

The fix is one system call in a path that already makes dozens. Forty starts of `alpine true`, timed:

- without the step: **13.5 ms** each
- with it: **13.4 ms** each

The difference is noise. Closing what you didn't open costs nothing, and buys the one escape that walks past every other wall.

## What it can't do yet

- **A descriptor handed over on purpose.** Some runtimes let you pass one in (a socket, a log). We don't, and if we did, that one would need an exception to this rule — and all the care that goes with it.
- **A bug in a call we allow.** `close_range` shuts the caller's doors; it can't fix a hole in the kernel behind a call on our list. That's the wall a virtual machine adds, and we don't.
- **What the program does to itself.** It can still fill its own disk or spin its own CPU, up to the limits lesson 03 set. Breaking *out* is what we stopped here.

## Check it

- The before-and-after: a leaked directory handle reads and writes the host, then can't.
- You can say why `pivot_root` and dropped capabilities don't revoke a descriptor the caller already held.
- You can name the flag (`CLOSE_RANGE_CLOEXEC`) and why it sets rather than closes.
- You took one bolt out of another lock, saw its test go red, and put it back.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| A program says a descriptor it expected is a `nonexistent directory` | It was the caller's, and `Shut` closed it. Hand data in through a volume or through 0/1/2, never a stray descriptor |
| `the_callers_open_files_stay_out` is red | The `Shut` step is missing, or something opens a descriptor without close-on-exec after it runs |
| `cargo test` can't find `SYS_close_range` or `CLOSE_RANGE_CLOEXEC` | A `libc` too old to name them; `cargo update -p libc` |
| The container starts but `/proc/self/fd` still lists a descriptor above 2 | It's the program's own, opened after it started — `ls` itself holds a handle to the directory it's reading. Nothing of yours or `rb`'s survives the `execve` |

Next: [Run the runtime gate](10-run-the-runtime-gate.md).

Read more: [close_range(2)](https://man7.org/linux/man-pages/man2/close_range.2.html), whose notes explain why one call is better than a loop.
