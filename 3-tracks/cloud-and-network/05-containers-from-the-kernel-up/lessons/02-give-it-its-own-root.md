# 02 Give it its own root

> Cloud and network track: Containers from the kernel up · Time: ~7 h · Builds on: 01

## The problem

The program from lesson 01 thinks it's alone on the machine, and can read every file in your home directory. Its `/sys` lists your network cards, and `ps` gives up.

A container should see its own files and nothing else. So where do those files come from, and how do you take the others away from a process that's already running?

## The mental model

A **root file system** is only a directory with the files a program needs: itself, its libraries, a few settings. An image is a packed version of one. The kernel's own directories aren't in it. `/proc`, `/sys` and `/dev` are windows into the kernel, and each container needs new ones.

What a process sees as `/` is a property of its mount namespace, and `pivot_root` changes it:

~~~text
 before             after pivot_root        after "leave the old root"

 /  (yours)         /  = rootfs             /  = rootfs
 ├── home           ├── bin                 ├── bin
 ├── dev            ├── proc  new           ├── proc
 └── …/rootfs       └── dev   new           └── dev
      └── bin
                    working directory       working directory = /
                    = your old /            your old / is gone
~~~

The middle state is useful. **Absolute paths lead into the new root, and relative paths into the old one.** That's how you carry things across: mount the old `dev/null` on the new `/dev/null`.

| Term | Meaning here |
|---|---|
| **Mount namespace** | A list of what's mounted where. Yours starts as a copy of its parent's |
| **Bind mount** | Shows an existing file or directory in a second place |
| **Private** | A mount that doesn't pass on changes to copies in other namespaces, and doesn't receive any |
| **`pivot_root`** | Swaps the root of a mount namespace, so that the old one can be unmounted |

Why not `chroot`, which is older and simpler? It changes where a process *starts looking*, and nothing else. All of your mounts are still there, and a process with enough power can walk back to them. You'll do that in lesson 09.

## The pattern

**Take away by leaving out, not by hiding.** Don't list the things that a container mustn't see: you'll forget one. Start with an empty view, add what it needs, and drop the rest in one move.

## Build it

### Step 1: Make a root file system

Lesson 05 downloads real images. Until then, take a few programs from your own machine:

<!-- file: lab/rootfs.sh -->
~~~sh
#!/bin/sh
# Makes a root file system from programs of this machine: lab/rootfs.sh DIR PROGRAM...
set -eu
root=$1; shift
mkdir -p "$root/bin" "$root/etc" "$root/tmp"
echo 'root:x:0:0:root:/:/bin/sh' > "$root/etc/passwd"
echo 'root:x:0:' > "$root/etc/group"
for name; do
    program=$(which "$name")
    cp -L "$program" "$root/bin/$name"
    # ldd lists the libraries a program needs, each with the path where it looks for it.
    ldd "$program" | grep -o '/[^ ]*' | while read -r library; do
        # Newer systems call /lib by its longer name, /usr/lib. In here it's always /lib.
        to=$root${library#/usr}
        mkdir -p "$(dirname "$to")"
        cp -L "$library" "$to"
    done
done
~~~

~~~bash
chmod +x lab/rootfs.sh
lab/rootfs.sh rootfs sh cat cp env grep head hostname id ls mount ps readlink sleep stat touch true
find rootfs -type f | wc -l; du -sh rootfs; find rootfs -type d | sort
~~~

<!-- run: chmod +x lab/rootfs.sh && lab/rootfs.sh rootfs sh cat cp env grep head hostname id ls mount ps readlink sleep stat touch true -->

~~~text
34
8.5M	rootfs
rootfs
rootfs/bin
rootfs/etc
rootfs/lib
rootfs/lib/x86_64-linux-gnu
rootfs/lib64
rootfs/tmp
~~~

A few megabytes, and most of it is libraries. Leave one library out, and the program doesn't start. That's the whole reason why images exist.

On Ubuntu 26.04 it's about 110 MB. There, `ls`, `cat` and most of the other small ones are a single program of 12 MB that goes by many names, and the script makes a copy for each name.

### Step 2: Do it by hand

~~~bash
unshare --user --map-root-user --mount --pid --fork sh -c '
  mount --bind rootfs rootfs
  cd rootfs
  mkdir -p proc && mount -t proc proc proc
  /sbin/pivot_root . .
  exec /bin/sh -c "ls /; ps ax; echo mounts: \$(grep -c . /proc/self/mountinfo)"'
~~~

~~~text
bin
etc
lib
lib64
proc
tmp
    PID TTY      STAT   TIME COMMAND
      1 ?        S      0:00 /bin/sh -c ls /; ps ax; echo mounts: $(grep -c . /proc/self/mountinfo)
      7 ?        R      0:00 ps ax
mounts: 37
~~~

Five commands, and there's a container with its own root and its own `ps`. The first command mounts the directory on itself, because `pivot_root` only accepts a mount.

But look at the last line. This container has two mounts, and the kernel counts 37 on the reference machine. The others are yours. They're still there, *under* the new root, and nothing has let go of them.

### Step 3: More system calls

<!-- edit: runbox/src/sys.rs -->
~~~rust

use std::ffi::{CStr, c_int, c_long};
use std::fs::File;
~~~

Replace it with:

~~~rust

use std::ffi::{CStr, c_int, c_long, c_ulong};
use std::fs::File;
~~~

<!-- edit: runbox/src/sys.rs -->
~~~rust
    check(unsafe { libc::sethostname(name.as_ptr(), name.count_bytes()) } as c_long)?;
    Ok(())
~~~

Replace it with:

~~~rust
    check(unsafe { libc::sethostname(name.as_ptr(), name.count_bytes()) } as c_long)?;
    Ok(())
}

/// Mounts something, or changes a mount. `mount(2)` lists what the flags can do.
pub fn mount(
    source: &CStr,
    target: &CStr,
    kind: &CStr,
    flags: c_ulong,
    data: &CStr,
) -> io::Result<()> {
    // SAFETY: four strings that end in zero, and a number.
    check(unsafe {
        libc::mount(
            source.as_ptr(),
            target.as_ptr(),
            kind.as_ptr(),
            flags,
            data.as_ptr().cast(),
        )
    } as c_long)?;
    Ok(())
}

/// Makes `root` the root directory of this mount namespace. The old one stays, as the working
/// directory: absolute paths now lead into the new root, and relative ones into the old.
pub fn pivot(root: &CStr) -> io::Result<()> {
    // SAFETY: strings that end in zero. `old` is ours to close.
    unsafe {
        check(libc::chdir(root.as_ptr()) as c_long)?;
        let flags = libc::O_PATH | libc::O_DIRECTORY | libc::O_CLOEXEC;
        let old = check(libc::open(c"/".as_ptr(), flags) as c_long)?;
        let old = OwnedFd::from_raw_fd(old as c_int);
        check(libc::syscall(
            libc::SYS_pivot_root,
            c".".as_ptr(),
            c".".as_ptr(),
        ))?;
        check(libc::fchdir(old.as_raw_fd()) as c_long)?;
    }
    Ok(())
}

/// Lets go of the root directory that `pivot` left behind.
pub fn leave_old_root() -> io::Result<()> {
    // SAFETY: strings that end in zero.
    unsafe {
        check(libc::umount2(c".".as_ptr(), libc::MNT_DETACH) as c_long)?;
        check(libc::chdir(c"/".as_ptr()) as c_long)?;
    }
    Ok(())
}

/// Makes a directory, unless there's something by that name.
pub fn directory(path: &CStr) -> io::Result<()> {
    // SAFETY: a string that ends in zero.
    match check(unsafe { libc::mkdir(path.as_ptr(), 0o755) } as c_long) {
        Err(e) if e.kind() != io::ErrorKind::AlreadyExists => Err(e),
        _ => Ok(()),
    }
}

/// Makes an empty file, for something to be mounted on.
pub fn empty_file(path: &CStr) -> io::Result<()> {
    let flags = libc::O_CREAT | libc::O_EXCL | libc::O_WRONLY | libc::O_CLOEXEC;
    // SAFETY: a string that ends in zero, and a descriptor that's ours to close.
    unsafe {
        let fd = check(libc::open(path.as_ptr(), flags, 0o644) as c_long)?;
        drop(OwnedFd::from_raw_fd(fd as c_int));
    }
    Ok(())
}

pub fn link(target: &CStr, path: &CStr) -> io::Result<()> {
    // SAFETY: strings that end in zero.
    check(unsafe { libc::symlink(target.as_ptr(), path.as_ptr()) } as c_long)?;
    Ok(())
~~~

- **`pivot`** opens the old root before the swap, and makes it the working directory after it. That's the middle picture above.
- **`leave_old_root`** then unmounts `.`, the old root with everything in it. `MNT_DETACH` means: take it out of sight now, and clean up when nobody uses it any more.

### Step 4: The new root, step by step

<!-- file: runbox/src/root.rs -->
~~~rust
//! Gives a container a file system of its own: its root, /proc, /sys and a small /dev.

use std::ffi::{CStr, CString, c_ulong};
use std::fmt;
use std::io;
use std::path::Path;

use libc::{MS_BIND, MS_NODEV, MS_NOEXEC, MS_NOSUID, MS_PRIVATE, MS_RDONLY, MS_REC};

use crate::start::c_string;
use crate::sys;

/// One change to the file system, with everything it needs, for the new process to make.
pub enum Step {
    /// Mounts a directory on itself.
    Own(CString),
    Mount {
        source: &'static CStr,
        target: &'static CStr,
        kind: &'static CStr,
        flags: c_ulong,
        data: &'static CStr,
    },
    Pivot(CString),
    Directory(&'static CStr),
    File(&'static CStr),
    Link(&'static CStr, &'static CStr),
    LeaveOldRoot,
}

impl Step {
    pub fn run(&self) -> io::Result<()> {
        match self {
            Step::Mount {
                source,
                target,
                kind,
                flags,
                data,
            } => sys::mount(source, target, kind, *flags, data),
            Step::Own(path) => sys::mount(path, path, c"", MS_BIND | MS_REC, c""),
            Step::Pivot(root) => sys::pivot(root),
            Step::Directory(path) => sys::directory(path),
            Step::File(path) => sys::empty_file(path),
            Step::Link(target, path) => sys::link(target, path),
            Step::LeaveOldRoot => sys::leave_old_root(),
        }
    }
}

impl fmt::Display for Step {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        match self {
            Step::Mount { source, target, .. } => write!(f, "mount {source:?} on {target:?}"),
            Step::Own(path) => write!(f, "mount {path:?} on itself"),
            Step::Pivot(root) => write!(f, "make {root:?} the root"),
            Step::Directory(path) | Step::File(path) | Step::Link(_, path) => {
                write!(f, "make {path:?}")
            }
            Step::LeaveOldRoot => write!(f, "leave the old root"),
        }
    }
}

fn mount(
    source: &'static CStr,
    target: &'static CStr,
    kind: &'static CStr,
    flags: c_ulong,
    data: &'static CStr,
) -> Step {
    Step::Mount {
        source,
        target,
        kind,
        flags,
        data,
    }
}

/// The devices a program may expect. None of them leads to hardware. First where they are in
/// the old root, then where they go in the new one.
const DEVICES: [(&CStr, &CStr); 6] = [
    (c"dev/null", c"/dev/null"),
    (c"dev/zero", c"/dev/zero"),
    (c"dev/full", c"/dev/full"),
    (c"dev/random", c"/dev/random"),
    (c"dev/urandom", c"/dev/urandom"),
    (c"dev/tty", c"/dev/tty"),
];

pub fn steps(root: &Path) -> io::Result<Vec<Step>> {
    let root = root
        .canonicalize()
        .map_err(|e| io::Error::new(e.kind(), format!("{}: {e}", root.display())))?;
    let root = c_string(
        root.to_str()
            .ok_or_else(|| io::Error::other("the root's path isn't UTF-8"))?,
    )?;
    let safe = MS_NOSUID | MS_NODEV | MS_NOEXEC;
    let mut steps = vec![
        // What we mount stays in here, and what's mounted out there from now on stays there.
        mount(c"none", c"/", c"", MS_REC | MS_PRIVATE, c""),
        // Only a mount can become the root, so mount the directory on itself.
        Step::Own(root.clone()),
        Step::Pivot(root),
        // From here on, absolute paths can't leave the new root, not even through a link that
        // somebody put into it.
        Step::Directory(c"/proc"),
        mount(c"proc", c"/proc", c"proc", safe, c""),
        Step::Directory(c"/sys"),
        mount(c"sysfs", c"/sys", c"sysfs", safe | MS_RDONLY, c""),
        Step::Directory(c"/dev"),
        mount(
            c"tmpfs",
            c"/dev",
            c"tmpfs",
            MS_NOSUID | MS_NOEXEC,
            c"mode=755,size=64k",
        ),
    ];
    for (old, new) in DEVICES {
        steps.push(Step::File(new)); // we may not make devices, but we may show existing ones
        steps.push(mount(old, new, c"", MS_BIND, c""));
    }
    steps.extend([
        Step::Directory(c"/dev/pts"),
        mount(
            c"devpts",
            c"/dev/pts",
            c"devpts",
            MS_NOSUID | MS_NOEXEC,
            c"newinstance,ptmxmode=0666,mode=620",
        ),
        Step::Link(c"pts/ptmx", c"/dev/ptmx"),
        Step::Directory(c"/dev/shm"),
        mount(c"tmpfs", c"/dev/shm", c"tmpfs", safe, c"mode=1777,size=64m"),
        Step::Link(c"/proc/self/fd", c"/dev/fd"),
        Step::Link(c"/proc/self/fd/0", c"/dev/stdin"),
        Step::Link(c"/proc/self/fd/1", c"/dev/stdout"),
        Step::Link(c"/proc/self/fd/2", c"/dev/stderr"),
        // The devices came from there, so this comes last.
        Step::LeaveOldRoot,
    ]);
    Ok(steps)
}
~~~

- **The swap comes first, and the mounts after it.** The root came from somebody else, and could have a symbolic link where you expect a directory. If you mounted `rootfs/dev` before the swap, a link `dev -> /tmp` would send you to *your* `/tmp`. After the swap, every absolute path stays inside, wherever a link points.
- **You can't make a device file.** That takes root on the real machine. But you can show one that exists, with a bind mount.
- **None of the six leads to hardware.** Your disk's device isn't in `/dev`, so there's nothing to open.
- **`/sys` is read-only, and `/proc` isn't yet.** Lesson 08 goes through what's in it.

Add it to the crate, and to the list of steps in `start.rs`:

<!-- edit: runbox/src/lib.rs -->
~~~rust

pub mod start;
~~~

Replace it with:

~~~rust

pub mod root;
pub mod start;
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
use std::os::unix::process::ExitStatusExt;
use std::process::ExitStatus;
use std::time::{Duration, Instant};

use crate::sys::{self, Side};
~~~

Replace it with:

~~~rust
use std::os::unix::process::ExitStatusExt;
use std::path::PathBuf;
use std::process::ExitStatus;
use std::time::{Duration, Instant};

use crate::root;
use crate::sys::{self, Side};
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
pub struct Spec {
    /// The program's path, then its arguments.
~~~

Replace it with:

~~~rust
pub struct Spec {
    /// The directory that becomes the program's `/`.
    pub root: PathBuf,
    /// The program's path, then its arguments.
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
    Hostname(CString),
    Exec(CString, Strings, Strings),
~~~

Replace it with:

~~~rust
    Hostname(CString),
    Fs(root::Step),
    Exec(CString, Strings, Strings),
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
            Step::Hostname(name) => sys::set_hostname(name),
            Step::Exec(path, args, env) => {
~~~

Replace it with:

~~~rust
            Step::Hostname(name) => sys::set_hostname(name),
            Step::Fs(step) => step.run(),
            Step::Exec(path, args, env) => {
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
            Step::Hostname(name) => write!(f, "set the hostname to {name:?}"),
            Step::Exec(path, ..) => write!(f, "run {path:?}"),
~~~

Replace it with:

~~~rust
            Step::Hostname(name) => write!(f, "set the hostname to {name:?}"),
            Step::Fs(step) => step.fmt(f),
            Step::Exec(path, ..) => write!(f, "run {path:?}"),
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust

fn c_string(s: &str) -> io::Result<CString> {
    CString::new(s).map_err(|_| io::Error::other(format!("{s:?} has a zero byte in it")))
~~~

Replace it with:

~~~rust

pub(crate) fn c_string(s: &str) -> io::Result<CString> {
    CString::new(s).map_err(|_| io::Error::other(format!("{s:?} has a zero byte in it")))
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
        .ok_or_else(|| io::Error::other("no command"))?;
    Ok(vec![
        Step::ResetSignals,
        Step::Hostname(c_string(&spec.hostname)?),
        Step::Exec(
            c_string(path)?,
            Strings::new(&spec.command)?,
            Strings::new(&spec.env)?,
        ),
    ])
}
~~~

Replace it with:

~~~rust
        .ok_or_else(|| io::Error::other("no command"))?;
    let mut steps = vec![
        Step::ResetSignals,
        Step::Hostname(c_string(&spec.hostname)?),
    ];
    steps.extend(root::steps(&spec.root)?.into_iter().map(Step::Fs));
    steps.push(Step::Exec(
        c_string(path)?,
        Strings::new(&spec.command)?,
        Strings::new(&spec.env)?,
    ));
    Ok(steps)
}
~~~

And `rb` takes the root as its first argument:

<!-- edit: runbox/src/main.rs -->
~~~rust
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [verb, command @ ..] = &args[..] else {
        usage()
~~~

Replace it with:

~~~rust
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [verb, root, command @ ..] = &args[..] else {
        usage()
~~~

<!-- edit: runbox/src/main.rs -->
~~~rust
    let spec = Spec {
        command: command.to_vec(),
~~~

Replace it with:

~~~rust
    let spec = Spec {
        root: root.into(),
        command: command.to_vec(),
~~~

<!-- edit: runbox/src/main.rs -->
~~~rust
fn usage() -> ! {
    eprintln!("usage: rb run PROGRAM [ARGUMENT...]");
    exit(2)
~~~

Replace it with:

~~~rust
fn usage() -> ! {
    eprintln!("usage: rb run ROOT PROGRAM [ARGUMENT...]");
    exit(2)
~~~

~~~bash
cargo build --manifest-path runbox/Cargo.toml
rb=$PWD/runbox/target/debug/rb
$rb run rootfs /bin/sh -c 'ls /; ps ax; ls /sys/class/net; ls /home'
~~~

<!-- run: cargo build --manifest-path runbox/Cargo.toml && runbox/target/debug/rb run rootfs /bin/sh -c 'ls /sys/class/net' | grep -x lo -->

~~~text
bin
dev
etc
lib
lib64
proc
sys
tmp
    PID TTY      STAT   TIME COMMAND
      1 ?        S      0:00 /bin/sh -c ls /; ps ax; ls /sys/class/net; ls /home
      3 ?        R      0:00 ps ax
lo
ls: cannot access '/home': No such file or directory
~~~

Every complaint from lesson 01 is gone. Now count the mounts as you did by hand:

~~~bash
$rb run rootfs /bin/sh -c 'echo mounts: $(grep -c . /proc/self/mountinfo)'
~~~

~~~text
mounts: 12
~~~

Those 12 are the ones you made. Name them from `root.rs`, then check with `cat /proc/self/mountinfo`.

### Step 5: Look at the devices

~~~bash
$rb run rootfs /bin/ls -l /dev
~~~

~~~text
total 0
lrwxrwxrwx 1 root  root    13 Dec 25 18:58 fd -> /proc/self/fd
crw-rw-rw- 1 65534 65534 1, 7 Dec 24 21:12 full
crw-rw-rw- 1 65534 65534 1, 3 Dec 24 21:12 null
lrwxrwxrwx 1 root  root     8 Dec 25 18:58 ptmx -> pts/ptmx
drwxr-xr-x 2 root  root     0 Dec 25 18:58 pts
crw-rw-rw- 1 65534 65534 1, 8 Dec 24 21:12 random
drwxrwxrwt 2 root  root    40 Dec 25 18:58 shm
lrwxrwxrwx 1 root  root    15 Dec 25 18:58 stderr -> /proc/self/fd/2
lrwxrwxrwx 1 root  root    15 Dec 25 18:58 stdin -> /proc/self/fd/0
lrwxrwxrwx 1 root  root    15 Dec 25 18:58 stdout -> /proc/self/fd/1
crw-rw-rw- 1 65534 65534 5, 0 Dec 25 18:29 tty
crw-rw-rw- 1 65534 65534 1, 9 Dec 24 21:12 urandom
crw-rw-rw- 1 65534 65534 1, 5 Dec 24 21:12 zero
~~~

Who's user 65534, and why do the links belong to root?

<details>
<summary>Answer</summary>

The device files belong to the real root. That user isn't in the container's ID map, so the kernel shows "nobody". The links and directories were made by the container's root, which is you.

So "root" in here is not the root that owns the machine's devices. You can use `/dev/null` because its permissions allow everybody.

</details>

### Step 6: Test it

The tests get a root of their own from the same script:

<!-- file: runbox/tests/common/mod.rs -->
~~~rust
//! What the tests share: a root file system, and a way to run things in it.

use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::sync::OnceLock;

const PROGRAMS: [&str; 16] = [
    "sh", "cat", "cp", "env", "grep", "head", "hostname", "id", "ls", "mount", "ps", "readlink",
    "sleep", "stat", "touch", "true",
];

/// A root file system of this test program's own, with a few programs in it.
pub fn root() -> &'static Path {
    static ROOT: OnceLock<PathBuf> = OnceLock::new();
    ROOT.get_or_init(|| fresh_root("root"))
}

pub fn fresh_root(name: &str) -> PathBuf {
    let program = std::env::current_exe().unwrap();
    let program = program.file_name().unwrap().to_str().unwrap();
    let root = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("{program}-{name}"));
    let _ = std::fs::remove_dir_all(&root);
    let made = Command::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../lab/rootfs.sh"))
        .arg(&root)
        .args(PROGRAMS)
        .status();
    assert!(made.unwrap().success());
    root
}

pub fn rb(root: &Path, command: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_rb"))
        .arg("run")
        .arg(root)
        .args(command)
        .output()
        .unwrap()
}

/// What a shell script prints in a container.
pub fn sh(root: &Path, script: &str) -> String {
    let out = rb(root, &["/bin/sh", "-c", script]);
    assert!(out.status.success(), "{out:?}");
    String::from_utf8(out.stdout).unwrap()
}
~~~

<!-- file: runbox/tests/root.rs -->
~~~rust
//! What a container sees of the file system, and what it doesn't.

mod common;

use std::fs;
use std::os::unix::fs::symlink;

use common::{fresh_root, rb, root, sh};

#[test]
fn it_sees_its_own_files_and_none_of_ours() {
    assert_eq!(
        sh(root(), "ls /"),
        "bin\ndev\netc\nlib\nlib64\nproc\nsys\ntmp\n"
    );
    let ours = env!("CARGO_MANIFEST_DIR");
    for path in [
        ours.to_string(),
        format!("../../../../../..{ours}"),
        format!("/proc/1/cwd{ours}"),
    ] {
        assert!(!rb(root(), &["/bin/ls", &path]).status.success(), "{path}");
    }
}

#[test]
fn it_starts_in_its_own_root() {
    assert_eq!(
        sh(root(), "readlink /proc/self/cwd; ls"),
        format!("/\n{}", sh(root(), "ls /"))
    );
}

#[test]
fn no_mount_of_ours_is_left() {
    let mounts = sh(
        root(),
        "while read a b c d where rest; do echo $where; done < /proc/self/mountinfo",
    );
    let devices = ["null", "zero", "full", "random", "urandom", "tty"].map(|d| format!("/dev/{d}"));
    let mut expected = vec!["/", "/proc", "/sys", "/dev"];
    expected.extend(devices.iter().map(String::as_str));
    expected.extend(["/dev/pts", "/dev/shm"]);
    assert_eq!(mounts.lines().collect::<Vec<_>>(), expected);
}

#[test]
fn proc_and_sys_are_about_the_container() {
    assert_eq!(sh(root(), "ls /sys/class/net"), "lo\n");
    // Itself and `ls`, instead of everything on this machine.
    let ids = sh(root(), "ls /proc | grep -c '^[0-9]'");
    assert!(ids.trim().parse::<u32>().unwrap() <= 3, "{ids}");
}

#[test]
fn the_devices_are_devices() {
    let kinds = sh(
        root(),
        "cd /dev; stat -c %F null zero full random urandom tty",
    );
    assert_eq!(kinds, "character special file\n".repeat(6));
    let full = sh(
        root(),
        "cat /etc/passwd 2>&1 > /dev/full | grep -o 'No space left'",
    );
    assert_eq!(full, "No space left\n");
    assert_eq!(
        sh(root(), "echo x > /dev/shm/a; echo out > /dev/stdout"),
        "out\n"
    );
}

#[test]
fn a_mount_in_there_does_not_reach_us() {
    sh(
        root(),
        "mount -t tmpfs none /tmp && touch /tmp/inside && ls /tmp/inside",
    );
    assert!(!root().join("tmp/inside").exists());
}

#[test]
fn a_link_in_the_root_cannot_send_our_mounts_elsewhere() {
    let root = fresh_root("hostile");
    // To us, this path leads to our own /tmp. In the container, it has to mean the container's.
    symlink("/tmp", root.join("dev")).unwrap();
    assert_eq!(sh(&root, "echo x > /dev/null; ls /tmp/null"), "/tmp/null\n");
    assert_eq!(
        fs::read_link(root.join("dev")).unwrap().to_str(),
        Some("/tmp")
    );
}

#[test]
fn a_missing_root_is_an_error_with_its_name() {
    let out = rb("/no/such/root".as_ref(), &["/bin/sh"]);
    let why = String::from_utf8(out.stderr).unwrap();
    assert_eq!(
        why,
        "rb: /no/such/root: No such file or directory (os error 2)\n"
    );
}
~~~

Lesson 01's tests now run their programs in it too:

<!-- edit: runbox/tests/start.rs -->
~~~rust
//! Runs real containers. Their programs come from this machine, until lesson 02.
~~~

Replace it with:

~~~rust
//! Starting, ending, and what a program finds when it wakes up.

mod common;
~~~

<!-- edit: runbox/tests/start.rs -->
~~~rust
fn rb(command: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_rb"))
        .arg("run")
        .args(command)
        .output()
        .unwrap()
}

/// What a shell script prints in a container.
fn sh(script: &str) -> String {
    let out = rb(&["/bin/sh", "-c", script]);
    assert!(out.status.success(), "{out:?}");
    String::from_utf8(out.stdout).unwrap()
}
~~~

Replace it with:

~~~rust
fn rb(command: &[&str]) -> Output {
    common::rb(common::root(), command)
}

fn sh(script: &str) -> String {
    common::sh(common::root(), script)
}
~~~

<!-- edit: runbox/tests/start.rs -->
~~~rust
    let mut child = Command::new(env!("CARGO_BIN_EXE_rb"))
        .args(["run", "/bin/sh", "-c", script])
        .stdout(Stdio::piped())
~~~

Replace it with:

~~~rust
    let mut child = Command::new(env!("CARGO_BIN_EXE_rb"))
        .arg("run")
        .arg(common::root())
        .args(["/bin/sh", "-c", script])
        .stdout(Stdio::piped())
~~~

<!-- edit: runbox/tests/start.rs -->
~~~rust
    let mut spec = Spec {
        command: vec!["/bin/true".into()],
~~~

Replace it with:

~~~rust
    let mut spec = Spec {
        root: common::root().into(),
        command: vec!["/bin/true".into()],
~~~

~~~bash
cargo test --manifest-path runbox/Cargo.toml
~~~

<!-- run: cargo fmt --manifest-path runbox/Cargo.toml --check && cargo clippy --quiet --manifest-path runbox/Cargo.toml --all-targets -- -D warnings && cargo test --manifest-path runbox/Cargo.toml -->

Sixteen tests pass, eight in each file. `no_mount_of_ours_is_left` is the one that follows this lesson's pattern: it doesn't look for things that shouldn't be there. It has the full list of what may be, and refuses anything else.

## Break it

**Forget to leave.** Remove the last step, `Step::LeaveOldRoot`, build, and look around in two ways:

~~~bash
$rb run rootfs /bin/sh -c 'ls | head -8; echo; ls / | head -3'
~~~

~~~text
bin
bin.usr-is-merged
boot
dev
etc
home
init
lib

bin
dev
etc
~~~

`ls /` shows the container. `ls` shows **your whole machine**, because the working directory is still your old root. `cat home/you/.ssh/id_ed25519` would work as well.

The container looked perfectly normal until somebody left out a slash. In 2024, runc, the program under Docker, had a hole of this shape ([CVE-2024-21626](https://nvd.nist.gov/vuln/detail/CVE-2024-21626)): a file descriptor to a directory of the host was left open, and an image could choose it as its working directory.

**Leave too early.** Now put the step back, but right after `Step::Pivot(root)`:

~~~bash
$rb run rootfs /bin/sh -c 'echo secret > /dev/null; cat /dev/null; stat -c %F /dev/null'
~~~

~~~text
secret
regular file
~~~

No error anywhere. The old root was gone, so the relative path `dev/null` led into the new one, to the empty file that was waiting to be covered. It was mounted on itself. Now `/dev/null` keeps everything that's thrown away, in memory, until the 64 kB of `/dev` are full. Only `the_devices_are_devices` fails.

Put the step back where it belongs, and run the tests.

## What it can't do yet

~~~bash
$rb run rootfs /bin/touch /hello; ls rootfs
~~~

`hello` is in *your* `rootfs`. Two containers with the same root would write into each other's files, and the second one wouldn't start clean. Lesson 06 gives each its own thin layer on top. First, lesson 03 makes sure that one container can't use up the machine.

~~~bash
rm rootfs/hello
~~~

## Check it

- `ls /home` fails inside, and `ps ax` lists only the container's processes.
- All sixteen tests pass.
- You can draw the middle picture from memory, and say what a relative path means in it.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `couldn't make "…" the root: Invalid argument` | The directory isn't a mount. `Step::Own` must come before `Step::Pivot` |
| `couldn't run "/bin/sh": No such file or directory`, but it's there | A library is missing, or the loader in `lib64`. The kernel reports the *loader's* absence with the program's name |
| `/dev/null` keeps what you write to it | It was mounted on itself. The working directory must be the old root until every device is mounted |
| `lab/rootfs.sh` stops without a word | `which` didn't find one of the programs. Install it, or leave it out |

Next: [Limit what it uses](03-limit-what-it-uses.md).

Read more: [pivot_root(2)](https://man7.org/linux/man-pages/man2/pivot_root.2.html), whose notes explain `pivot_root(".", ".")`, and [mount_namespaces(7)](https://man7.org/linux/man-pages/man7/mount_namespaces.7.html).
