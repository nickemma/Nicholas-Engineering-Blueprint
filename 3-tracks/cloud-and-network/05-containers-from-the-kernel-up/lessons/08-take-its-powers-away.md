# 08 Take its powers away

> Cloud and network track: Containers from the kernel up · Time: ~9 h · Builds on: 07

## The problem

Ask your container what it may do:

~~~bash
look='grep -E "CapEff|NoNewPrivs|Seccomp:" /proc/self/status
dmesg | wc -l
unshare -r id -u
umount /sys/fs/cgroup && echo unmounted
echo 1 > /proc/sys/net/ipv4/ip_forward && echo changed'
$rb run alpine:3.22 sh -c "$look"
~~~

~~~text
CapEff:	000001ffffffffff
NoNewPrivs:	0
Seccomp:	0
2220
0
unmounted
changed
~~~

Every power there is. It read 2,220 lines of *your machine's* kernel log. (If you see `Operation not permitted` there, your distribution has closed the log for everybody but root. That's your machine's lock, and not your container's.) It made a new world inside its own. It took away a mount that you had put there. And you ran it to see a version number.

"But it's only root in its own namespace." True, and that's a wall. Behind that wall is the whole kernel, with some 400 system calls, and each of them is code that may have a mistake in it. Most escapes of the last years began with a call that the container never needed.

## The mental model

Think of three questions that the kernel asks, one after the other, before it does anything:

~~~text
 program ──▶ system call ──▶ 1. seccomp         May this program make this call at all?
                             2. the call itself  Has it got the capability for what it wants?
                             3. the file system  Is this file there, and may it be written?
~~~

| Lock | What it is |
|---|---|
| **Capabilities** | What used to be "root" is cut into 41 pieces. `CAP_NET_ADMIN` changes networks, `CAP_SYS_ADMIN` mounts, and does a hundred other things |
| **no_new_privs** | A promise: no program that starts from here on gets more than the one that started it |
| **seccomp** | A small program of *yours* that runs in the kernel, at every system call, and answers yes or no |
| **Covered and read-only mounts** | What isn't there can't be read, and what's read-only can't be changed |

## The pattern

**Give up what you don't need, while you still know what you need.** The runtime needs to mount. The program doesn't. The moment in between, just before `execve`, is the last one at which anybody knows both.

And **use more than one lock**. Each of these four has had holes. An attacker needs one that goes through all of them at the same place.

## Build it

### Step 1: Read a filter

A seccomp filter is a program for a tiny machine: one register, no memory to write to, and jumps that only go forward. So it always ends. It gets to see this, and nothing else:

~~~text
 offset 0        4         8                    16      24      …
 ┌──────────┬─────────┬────────────────────┬───────┬───────┬─────┐
 │ number   │ machine │ instruction pointer│ arg 0 │ arg 1 │ …   │
 └──────────┴─────────┴────────────────────┴───────┴───────┴─────┘
~~~

To refuse one call, you'd expect to need four instructions: load the number, compare, and two answers. Here is the real thing:

~~~text
 load   [4]
 if value == x86_64 skip 1, else 0
 return KILL
 load   [0]
 if value == mount  skip 0, else 1
 return "Operation not permitted"
 return ALLOW
~~~

There are seven. The first three make sure that the numbers mean what you think. Why would they not?

<details>
<summary>Answer</summary>

Each kind of processor has its own list of numbers, and a 64-bit Intel kernel also runs old 32-bit programs with the old list. Number 21 is `access` in the new one, which is harmless. In the old one, it's `mount`. A filter that doesn't check can be walked around by any program that makes a 32-bit call.

</details>

### Step 2: Write the lock

<!-- edit: runbox/src/sys.rs -->
~~~rust
    check(unsafe { libc::rename(new.as_ptr(), path.as_ptr()) } as c_long).map(drop)
}
~~~

Replace it with:

~~~rust
    check(unsafe { libc::rename(new.as_ptr(), path.as_ptr()) } as c_long).map(drop)
}

/// Changes a mount, and with `all` those below it: MOUNT_ATTR_RDONLY and others are switched on.
/// The older way, mounting it again, needs all the other settings too, or it's refused.
pub fn restrict_mount(path: &CStr, settings: u64, all: bool) -> io::Result<()> {
    // From linux/mount.h: what to switch on, what to switch off, and two that we don't use.
    let change: [u64; 4] = [settings, 0, 0, 0];
    let flags = if all { libc::AT_RECURSIVE } else { 0 };
    // SAFETY: a string that ends in zero, and four numbers with their size.
    let done = unsafe {
        let (path, change) = (path.as_ptr(), change.as_ptr());
        let size = size_of::<[u64; 4]>();
        libc::syscall(
            libc::SYS_mount_setattr,
            libc::AT_FDCWD,
            path,
            flags,
            change,
            size,
        )
    };
    check(done).map(drop)
}

/// Set-user-ID programs, and files with capabilities of their own, don't give any from now on.
pub fn no_new_powers() -> io::Result<()> {
    // SAFETY: only numbers.
    check(unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) } as c_long).map(drop)
}

/// Gives up all capabilities that aren't in `keep`, from the next program on. When root starts a
/// program, the kernel gives it every capability in the "bounding set". So that's what shrinks,
/// and nothing can make it grow again.
pub fn keep_powers(keep: u64) -> io::Result<()> {
    for number in (0..64).filter(|n| keep & (1 << n) == 0) {
        // SAFETY: only numbers. A capability that the kernel doesn't know is an error.
        if unsafe { libc::prctl(libc::PR_CAPBSET_DROP, number, 0, 0, 0) } == -1 {
            let e = io::Error::last_os_error();
            if e.raw_os_error() != Some(libc::EINVAL) {
                return Err(e);
            }
        }
    }
    Ok(())
}

/// Lets a program decide about each system call of this process and all that it starts.
pub fn filter_calls(program: &[libc::sock_filter]) -> io::Result<()> {
    let program = libc::sock_fprog {
        len: program.len() as u16,
        filter: program.as_ptr().cast_mut(), // the kernel only reads it
    };
    let set = libc::SECCOMP_SET_MODE_FILTER;
    // SAFETY: a pointer and its length, and the kernel makes a copy.
    check(unsafe { libc::syscall(libc::SYS_seccomp, set, 0, &raw const program) }).map(drop)
}
~~~

`keep_powers` only touches the **bounding set**. My first version also set the three other sets, as every tutorial does. Then I took that part out, and no test failed. The kernel's rule explains it: when user 0 starts a program, the program gets what's in the bounding set, and what we had set before is forgotten. **Code that you can remove without anything changing is a finding, too.**

<!-- file: runbox/src/lock.rs -->
~~~rust
//! Takes away what a container's program doesn't need.

use std::fmt;
use std::io;

use libc::{BPF_ABS, BPF_JEQ, BPF_JGT, BPF_JMP, BPF_JSET, BPF_K, BPF_LD, BPF_RET, BPF_W};
use libc::{c_long, sock_filter};

use crate::sys;

/// The last things that happen before the program starts, in this order.
pub enum Step {
    /// From here on, no program can have more powers than the one that starts it.
    NoNewPowers,
    Powers(u64),
    Filter(Vec<sock_filter>),
}

impl Step {
    pub fn run(&self) -> io::Result<()> {
        match self {
            Step::NoNewPowers => sys::no_new_powers(),
            Step::Powers(keep) => sys::keep_powers(*keep),
            Step::Filter(program) => sys::filter_calls(program),
        }
    }
}

impl fmt::Display for Step {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        match self {
            Step::NoNewPowers => write!(f, "give up new powers"),
            Step::Powers(_) => write!(f, "give up its powers"),
            Step::Filter(_) => write!(f, "filter its system calls"),
        }
    }
}

pub fn steps() -> Vec<Step> {
    let keep = KEEP.iter().fold(0, |all, (number, _)| all | 1 << number);
    vec![
        Step::NoNewPowers,
        Step::Powers(keep),
        Step::Filter(filter()),
    ]
}

/// The capabilities that stay, of 41. The numbers are from linux/capability.h.
pub const KEEP: [(u32, &str); 8] = [
    (0, "CAP_CHOWN"),
    (1, "CAP_DAC_OVERRIDE"), // open files whatever their permissions
    (3, "CAP_FOWNER"),
    (4, "CAP_FSETID"),
    (5, "CAP_KILL"),
    (6, "CAP_SETGID"),
    (7, "CAP_SETUID"),
    (10, "CAP_NET_BIND_SERVICE"), // listen on ports below 1024
];

/// System calls that no ordinary program needs, and that have helped attackers before.
pub const REFUSED: &[c_long] = &[
    // Other worlds, and other views of this one.
    libc::SYS_unshare,
    libc::SYS_setns,
    libc::SYS_mount,
    libc::SYS_umount2,
    libc::SYS_pivot_root,
    libc::SYS_mount_setattr,
    libc::SYS_move_mount,
    libc::SYS_open_tree,
    libc::SYS_fsopen,
    libc::SYS_fsconfig,
    libc::SYS_fsmount,
    libc::SYS_fspick,
    libc::SYS_open_by_handle_at,
    // Other processes' memory and files.
    libc::SYS_ptrace,
    libc::SYS_process_vm_readv,
    libc::SYS_process_vm_writev,
    libc::SYS_pidfd_getfd,
    libc::SYS_kcmp,
    // Large and young parts of the kernel. Many ways out started here.
    libc::SYS_bpf,
    libc::SYS_perf_event_open,
    libc::SYS_userfaultfd,
    libc::SYS_io_uring_setup,
    libc::SYS_io_uring_enter,
    libc::SYS_io_uring_register,
    libc::SYS_fanotify_init,
    // Things of which the machine has only one, shared by all containers.
    libc::SYS_add_key,
    libc::SYS_request_key,
    libc::SYS_keyctl,
    libc::SYS_syslog,
    libc::SYS_settimeofday,
    libc::SYS_clock_settime,
    libc::SYS_adjtimex,
    libc::SYS_clock_adjtime,
    libc::SYS_sethostname,
    libc::SYS_setdomainname,
    libc::SYS_init_module,
    libc::SYS_finit_module,
    libc::SYS_delete_module,
    libc::SYS_kexec_load,
    libc::SYS_kexec_file_load,
    libc::SYS_reboot,
    libc::SYS_swapon,
    libc::SYS_swapoff,
    libc::SYS_acct,
    libc::SYS_quotactl,
    libc::SYS_quotactl_fd,
    // Old ways to change how the processor or the kernel treats a program.
    libc::SYS_personality,
    #[cfg(target_arch = "x86_64")]
    libc::SYS_iopl,
    #[cfg(target_arch = "x86_64")]
    libc::SYS_ioperm,
    #[cfg(target_arch = "x86_64")]
    libc::SYS_modify_ldt,
];

/// The newest call that we've thought about. Later ones don't exist, as far as programs can see.
pub const NEWEST: c_long = libc::SYS_mseal;

/// Sockets for this machine's own programs, for IPv4 and IPv6, and for asking about the network.
const FAMILIES: [i32; 4] = [
    libc::AF_UNIX,
    libc::AF_INET,
    libc::AF_INET6,
    libc::AF_NETLINK,
];

const NAMESPACES: i32 = libc::CLONE_NEWUSER
    | libc::CLONE_NEWPID
    | libc::CLONE_NEWNS
    | libc::CLONE_NEWUTS
    | libc::CLONE_NEWIPC
    | libc::CLONE_NEWNET
    | libc::CLONE_NEWCGROUP;

/// The same number means different calls on different processors. From linux/audit.h.
#[cfg(target_arch = "x86_64")]
pub const PROCESSOR: u32 = 0xc000_003e;
#[cfg(target_arch = "aarch64")]
pub const PROCESSOR: u32 = 0xc000_00b7;

// Where things are in what the kernel shows to the filter. An argument has 64 bits, and the
// kernel uses only the lower 32 of the ones that we look at. So we look at those, too.
const NUMBER: u32 = 0;
const ARCH: u32 = 4;
const fn argument(n: u32) -> u32 {
    16 + 8 * n
}

fn load(at: u32) -> sock_filter {
    instruction(BPF_LD | BPF_W | BPF_ABS, at, 0, 0)
}

/// If the comparison is true, skips `yes` instructions, and otherwise `no`.
fn jump(comparison: u32, with: u32, yes: u8, no: u8) -> sock_filter {
    instruction(BPF_JMP | comparison | BPF_K, with, yes, no)
}

fn answer(k: u32) -> sock_filter {
    instruction(BPF_RET | BPF_K, k, 0, 0)
}

fn instruction(code: u32, k: u32, jt: u8, jf: u8) -> sock_filter {
    let code = code as u16;
    sock_filter { code, jt, jf, k }
}

const fn error(number: i32) -> u32 {
    libc::SECCOMP_RET_ERRNO | number as u32
}

/// A program for the kernel. It runs at every system call, before the call does anything.
pub fn filter() -> Vec<sock_filter> {
    let allow = answer(libc::SECCOMP_RET_ALLOW);
    let refuse = answer(error(libc::EPERM));
    let unknown = answer(error(libc::ENOSYS));
    let mut program = vec![
        load(ARCH),
        jump(BPF_JEQ, PROCESSOR, 1, 0),
        answer(libc::SECCOMP_RET_KILL_PROCESS),
        load(NUMBER),
        jump(BPF_JGT, NEWEST as u32, 0, 1),
        unknown,
        // Its flags are in memory, where a filter can't look. Without it, programs use `clone`.
        jump(BPF_JEQ, libc::SYS_clone3 as u32, 0, 1),
        unknown,
    ];
    for call in REFUSED {
        program.extend([jump(BPF_JEQ, *call as u32, 0, 1), refuse]);
    }
    program.extend([
        jump(BPF_JEQ, libc::SYS_clone as u32, 0, 4),
        load(argument(0)),
        jump(BPF_JSET, NAMESPACES as u32, 0, 1),
        refuse,
        allow,
        // These two put characters into a terminal, as if you had typed them. The container
        // shares yours, and your shell reads from it when the container has ended.
        jump(BPF_JEQ, libc::SYS_ioctl as u32, 0, 5),
        load(argument(1)),
        jump(BPF_JEQ, libc::TIOCSTI as u32, 1, 0),
        jump(BPF_JEQ, libc::TIOCLINUX as u32, 0, 1),
        refuse,
        allow,
        jump(BPF_JEQ, libc::SYS_socket as u32, 1, 0),
        allow,
        load(argument(0)),
    ]);
    for family in FAMILIES {
        program.extend([jump(BPF_JEQ, family as u32, 0, 1), allow]);
    }
    program.push(answer(error(libc::EAFNOSUPPORT)));
    program
}
~~~

- **What's refused is a list, and what's new is refused as well.** Docker does it the other way: it lists what's *allowed*, more than 300 calls. That's safer and takes long to get right. Ours is a compromise. We name 50 calls that have nothing to do in a container. And everything newer than `NEWEST` doesn't exist, until somebody has thought about it.
- **Two kinds of "no".** "Not permitted" means: give up. "No such call" means: this kernel is too old, try another way. Programs treat them differently, and you'll see that below.
- **`clone3` is the sad one.** Its options are in a struct in memory, and a filter sees only the address. So it can't tell a new thread from a new user namespace, and has to refuse both. With "no such call", the C library falls back to `clone`, whose options are in a register.
- **Only half an argument.** The kernel uses the lower 32 bits of an `ioctl` request. Flatpak's filter compared all 64. An attacker set one bit in the upper half: the filter saw a number that it didn't know, and the kernel saw `TIOCSTI` (CVE-2019-10063).

### Step 3: Cover and freeze

<!-- edit: runbox/src/root.rs -->
~~~rust
use libc::{MS_BIND, MS_NODEV, MS_NOEXEC, MS_NOSUID, MS_PRIVATE, MS_RDONLY, MS_REC};
~~~

Replace it with:

~~~rust
use libc::{MS_BIND, MS_NODEV, MS_NOEXEC, MS_NOSUID, MS_PRIVATE, MS_RDONLY, MS_REC};

use libc::{MOUNT_ATTR_NODEV, MOUNT_ATTR_NOSUID, MOUNT_ATTR_RDONLY};
~~~

<!-- edit: runbox/src/root.rs -->
~~~rust
    Pivot(CString),
    /// Shows a directory of the old root in the new one.
    Volume(CString, CString),
    Directory(&'static CStr),
~~~

Replace it with:

~~~rust
    Pivot(CString),
    /// Shows a directory of the old root in the new one, with these restrictions.
    Volume(CString, CString, u64),
    /// Covers a file, or a directory, with an empty one.
    Hide(&'static CStr),
    /// Nobody can write to it any more.
    Freeze(&'static CStr),
    FreezeRoot,
    Directory(&'static CStr),
~~~

<!-- edit: runbox/src/root.rs -->
~~~rust
            Step::Pivot(root) => sys::pivot(root),
            Step::Volume(source, target) => {
                sys::directory(target)?;
                sys::mount(source, target, c"", MS_BIND | MS_REC, c"")
            }
            Step::Directory(path) => sys::directory(path),
~~~

Replace it with:

~~~rust
            Step::Pivot(root) => sys::pivot(root),
            Step::Volume(source, target, restrictions) => {
                sys::directory(target)?;
                sys::mount(source, target, c"", MS_BIND | MS_REC, c"")?;
                sys::restrict_mount(target, *restrictions, true)
            }
            Step::Hide(path) => {
                let hidden = match sys::mount(c"/dev/null", path, c"", MS_BIND, c"") {
                    Err(e) if e.kind() == io::ErrorKind::NotADirectory => {
                        sys::mount(c"tmpfs", path, c"tmpfs", MS_RDONLY, c"size=0")
                    }
                    result => result,
                };
                unless_missing(hidden)
            }
            Step::Freeze(path) => {
                unless_missing(sys::mount(path, path, c"", MS_BIND | MS_REC, c""))?;
                unless_missing(sys::restrict_mount(path, MOUNT_ATTR_RDONLY, true))
            }
            Step::FreezeRoot => sys::restrict_mount(c"/", MOUNT_ATTR_RDONLY, false),
            Step::Directory(path) => sys::directory(path),
~~~

<!-- edit: runbox/src/root.rs -->
~~~rust
            Step::Stack { .. } => write!(f, "lay the layers over each other"),
            Step::Volume(source, target) => write!(f, "mount /{source:?} on {target:?}"),
            Step::Pivot(root) => write!(f, "make {root:?} the root"),
~~~

Replace it with:

~~~rust
            Step::Stack { .. } => write!(f, "lay the layers over each other"),
            Step::Hide(path) => write!(f, "hide {path:?}"),
            Step::Freeze(path) => write!(f, "make {path:?} read-only"),
            Step::FreezeRoot => write!(f, "make the root read-only"),
            Step::Volume(source, target, _) => write!(f, "mount /{source:?} on {target:?}"),
            Step::Pivot(root) => write!(f, "make {root:?} the root"),
~~~

<!-- edit: runbox/src/root.rs -->
~~~rust

/// `volumes` are pairs: a directory of ours, and where it goes in the container.
pub fn steps(root: &Root, volumes: &[(PathBuf, String)]) -> io::Result<Vec<Step>> {
    // What we mount stays in here, and what's mounted out there from now on stays there.
~~~

Replace it with:

~~~rust

/// A directory of ours that the container sees. What's written there stays.
#[derive(Clone, Debug)]
pub struct Volume {
    pub source: PathBuf,
    /// Where it goes in the container.
    pub target: String,
    pub read_only: bool,
}

/// Parts of /proc and /sys that tell something about the machine, or change it. Most are closed
/// to us anyway, because we aren't the machine's root. This is for the day when one isn't.
const HIDDEN: [&CStr; 11] = [
    c"/proc/acpi",
    c"/proc/interrupts",
    c"/proc/kcore",
    c"/proc/keys",
    c"/proc/key-users",
    c"/proc/sched_debug",
    c"/proc/scsi",
    c"/proc/timer_list",
    c"/proc/timer_stats",
    c"/sys/devices/virtual/powercap",
    c"/sys/firmware",
];
const FROZEN: [&CStr; 5] = [
    c"/proc/bus",
    c"/proc/fs",
    c"/proc/irq",
    c"/proc/sys",
    c"/proc/sysrq-trigger",
];

/// Not every kernel has every file.
fn unless_missing(result: io::Result<()>) -> io::Result<()> {
    match result {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

/// With `frozen`, only volumes and a few places in memory can be written to.
pub fn steps(root: &Root, volumes: &[Volume], frozen: bool) -> io::Result<Vec<Step>> {
    // What we mount stays in here, and what's mounted out there from now on stays there.
~~~

<!-- edit: runbox/src/root.rs -->
~~~rust
    ]);
    for (source, target) in volumes {
        // Like the devices, it's reached from the old root. The target is a path in the new one.
        let source = absolute(source)?.into_bytes();
        let source = CString::new(source[1..].to_vec())?;
        steps.push(Step::Volume(source, c_string(target)?));
    }
~~~

Replace it with:

~~~rust
    ]);
    steps.extend(HIDDEN.map(Step::Hide));
    steps.extend(FROZEN.map(Step::Freeze));
    if frozen {
        for target in [c"/tmp", c"/run"] {
            steps.push(Step::Directory(target));
            steps.push(mount(
                c"tmpfs",
                target,
                c"tmpfs",
                MS_NOSUID | MS_NODEV,
                c"mode=1777,size=64m",
            ));
        }
    }
    for volume in volumes {
        // Like the devices, it's reached from the old root. The target is a path in the new one.
        let source = absolute(&volume.source)?.into_bytes();
        let source = CString::new(source[1..].to_vec())?;
        let target = c_string(&volume.target)?;
        let mut restrictions = MOUNT_ATTR_NOSUID | MOUNT_ATTR_NODEV;
        if volume.read_only {
            restrictions |= MOUNT_ATTR_RDONLY;
        }
        steps.push(Step::Volume(source, target, restrictions));
    }
~~~

`Hide` puts `/dev/null` over a file. If it's a directory, that fails, and it gets an empty file system instead. `Freeze` mounts a directory on itself, and makes that mount read-only.

None of this would be worth anything alone. A program that may unmount takes the cover off again, as you've seen. **The covers hold because the capability to remove them is gone, and `umount2` with it.** That's what "more than one lock" looks like in practice.

<!-- edit: runbox/src/start.rs -->
~~~rust
use crate::limit::{Group, Limits, Usage};
use crate::net::{self, Helpers, Network};
use crate::root::{self, Root};
use crate::stack::new_id;
~~~

Replace it with:

~~~rust
use crate::limit::{Group, Limits, Usage};
use crate::lock;
use crate::net::{self, Helpers, Network};
use crate::root::{self, Root, Volume};
use crate::stack::new_id;
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
    pub root: Root,
    /// Directories of ours, and where the container sees them. What's written there stays.
    pub volumes: Vec<(PathBuf, String)>,
    /// The program, then its arguments.
~~~

Replace it with:

~~~rust
    pub root: Root,
    pub volumes: Vec<Volume>,
    /// The program can write only to volumes, /tmp, /run and /dev/shm.
    pub read_only: bool,
    /// The program, then its arguments.
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
            volumes: vec![],
            command: command.iter().map(|s| s.to_string()).collect(),
~~~

Replace it with:

~~~rust
            volumes: vec![],
            read_only: false,
            command: command.iter().map(|s| s.to_string()).collect(),
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
    Enter(CString),
    /// The first of these files that's there, with its arguments and its environment.
~~~

Replace it with:

~~~rust
    Enter(CString),
    Lock(lock::Step),
    /// The first of these files that's there, with its arguments and its environment.
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
            Step::Enter(path) => sys::enter(path),
            Step::Exec(paths, args, env) => {
~~~

Replace it with:

~~~rust
            Step::Enter(path) => sys::enter(path),
            Step::Lock(step) => step.run(),
            Step::Exec(paths, args, env) => {
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
            Step::Enter(path) => write!(f, "go to {path:?}"),
            Step::Exec(_, args, _) => write!(f, "run {:?}", args.owned[0]),
~~~

Replace it with:

~~~rust
            Step::Enter(path) => write!(f, "go to {path:?}"),
            Step::Lock(step) => step.fmt(f),
            Step::Exec(_, args, _) => write!(f, "run {:?}", args.owned[0]),
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
    steps.extend(
        root::steps(&spec.root, &spec.volumes)?
            .into_iter()
~~~

Replace it with:

~~~rust
    steps.extend(
        root::steps(&spec.root, &spec.volumes, spec.read_only)?
            .into_iter()
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
    }
    steps.push(Step::Enter(c_string(&spec.directory)?));
    steps.push(Step::Exec(
~~~

Replace it with:

~~~rust
    }
    if spec.read_only {
        steps.push(Step::Fs(root::Step::FreezeRoot));
    }
    steps.push(Step::Enter(c_string(&spec.directory)?));
    // Everything above needed powers. The program doesn't.
    steps.extend(lock::steps().into_iter().map(Step::Lock));
    steps.push(Step::Exec(
~~~

The order at the end of `plan` isn't free. The filter comes last, because the steps before it need calls that it refuses. `NoNewPowers` comes first out of habit, and it's a good habit. An ordinary program may not install a filter without that promise. Otherwise somebody could give a set-user-ID program a filter that makes `setuid` fail quietly. Our child is root in its own namespace, so the kernel would let it off. I took the step out, and the filter still went in. Only the test noticed.

<!-- edit: runbox/src/lib.rs -->
~~~rust
pub mod limit;
pub mod net;
~~~

Replace it with:

~~~rust
pub mod limit;
pub mod lock;
pub mod net;
~~~

<!-- edit: runbox/src/main.rs -->
~~~rust
use runbox::net::{self, Network, Port};
use runbox::root::Root;
use runbox::start::{End, Spec, exit_code, start};
~~~

Replace it with:

~~~rust
use runbox::net::{self, Network, Port};
use runbox::root::{Root, Volume};
use runbox::start::{End, Spec, exit_code, start};
~~~

<!-- edit: runbox/src/main.rs -->
~~~rust
        eprintln!("       rb run [OPTION...] ./DIRECTORY PROGRAM [ARGUMENT...]");
        eprintln!("options: --memory SIZE, --cpus N, --pids N, --usage, --volume DIRECTORY:PATH,");
        eprintln!("         --network, --publish [ADDRESS:]PORT:PORT");
        exit(2)
~~~

Replace it with:

~~~rust
        eprintln!("       rb run [OPTION...] ./DIRECTORY PROGRAM [ARGUMENT...]");
        eprintln!(
            "options: --memory SIZE, --cpus N, --pids N, --usage, --volume DIRECTORY:PATH[:ro],"
        );
        eprintln!("         --read-only, --network, --publish [ADDRESS:]PORT:PORT");
        exit(2)
~~~

<!-- edit: runbox/src/main.rs -->
~~~rust
    usage: bool,
    volumes: Vec<(PathBuf, String)>,
    network: bool,
~~~

Replace it with:

~~~rust
    usage: bool,
    volumes: Vec<Volume>,
    read_only: bool,
    network: bool,
~~~

<!-- edit: runbox/src/main.rs -->
~~~rust
            "--usage" => options.usage = true,
            "--network" => options.network = true,
            "--publish" => options.ports.push(args.next()?.parse().ok()?),
            "--volume" => {
                let (ours, theirs) = args.next()?.split_once(':')?;
                options.volumes.push((ours.into(), theirs.into()));
            }
~~~

Replace it with:

~~~rust
            "--usage" => options.usage = true,
            "--read-only" => options.read_only = true,
            "--network" => options.network = true,
            "--publish" => options.ports.push(args.next()?.parse().ok()?),
            "--volume" => {
                let volume = args.next()?;
                let read_only = volume.strip_suffix(":ro");
                let (source, target) = read_only.unwrap_or(volume).split_once(':')?;
                options.volumes.push(Volume {
                    source: source.into(),
                    target: target.into(),
                    read_only: read_only.is_some(),
                });
            }
~~~

<!-- edit: runbox/src/main.rs -->
~~~rust
    spec.volumes = options.volumes.clone();
    spec.limits = options.limits.clone();
~~~

Replace it with:

~~~rust
    spec.volumes = options.volumes.clone();
    spec.read_only = options.read_only;
    spec.limits = options.limits.clone();
~~~

There's no option to switch the lock off. If you ever need one, `--privileged` is the word that Docker uses, and it's in a surprising number of deployment files.

~~~bash
cargo build --manifest-path runbox/Cargo.toml
$rb run alpine:3.22 sh -c "$look"
~~~

<!-- run: cargo build --manifest-path runbox/Cargo.toml -->

~~~text
CapEff:	00000000000004fb
NoNewPrivs:	1
Seccomp:	2
dmesg: klogctl: Operation not permitted
0
unshare: unshare(0x10000000): Operation not permitted
umount: can't unmount /sys/fs/cgroup: Operation not permitted
sh: can't create /proc/sys/net/ipv4/ip_forward: Read-only file system
~~~

Same image, same command. And if a program has no business writing to its own files:

~~~bash
$rb run --read-only alpine:3.22 sh -c 'echo x > /etc/motd; echo y > /tmp/y; cat /tmp/y'
~~~

~~~text
sh: can't create /etc/motd: Read-only file system
y
~~~

It's a cheap lock with a large effect. Someone who breaks into the program can't change it, or leave anything behind for the next start.

### Step 4: Test it

Two tests from lesson 02 aren't true any more, and that's good news. One expected that a container can mount something:

<!-- edit: runbox/tests/root.rs -->
~~~rust
use std::os::unix::fs::symlink;
~~~

Replace it with:

~~~rust
use std::os::unix::fs::symlink;

use runbox::start::{Spec, start};
~~~

<!-- edit: runbox/tests/root.rs -->
~~~rust
    expected.extend(["/dev/pts", "/dev/shm"]);
    assert_eq!(mounts.lines().collect::<Vec<_>>(), expected);
}
~~~

Replace it with:

~~~rust
    expected.extend(["/dev/pts", "/dev/shm"]);
    // What covers parts of /proc and /sys isn't the same on every kernel. lock.rs tests that.
    let covers = |path: &&str| {
        ["/proc/", "/sys/firmware", "/sys/devices"]
            .iter()
            .any(|p| path.starts_with(p))
    };
    let mounts: Vec<&str> = mounts.lines().filter(|path| !covers(path)).collect();
    assert_eq!(mounts, expected);
}
~~~

<!-- edit: runbox/tests/root.rs -->
~~~rust
#[test]
fn a_mount_in_there_does_not_reach_us() {
    sh(
        root(),
        "mount -t tmpfs none /tmp && touch /tmp/inside && ls /tmp/inside",
    );
    assert!(!root().join("tmp/inside").exists());
}
~~~

Replace it with:

~~~rust
#[test]
fn its_mounts_do_not_reach_us() {
    let running = start(&Spec::new(root(), &["sleep", "60"])).unwrap();
    let ours = fs::read_to_string("/proc/self/mountinfo").unwrap();
    assert!(!ours.contains(root().to_str().unwrap()), "{ours}");
    running.signal(libc::SIGKILL).unwrap();
    running.wait().unwrap();
}
~~~

<!-- edit: runbox/tests/stack.rs -->
~~~rust
use common::registry::{image_of, serve};
use runbox::root::Root;
use runbox::stack::Stack;
~~~

Replace it with:

~~~rust
use common::registry::{image_of, serve};
use runbox::root::{Root, Volume};
use runbox::stack::Stack;
~~~

<!-- edit: runbox/tests/stack.rs -->
~~~rust
    let mut spec = Spec::new(root, &["sh", "-c", &script]);
    spec.volumes = vec![(out.clone(), "/out".into())];
    let end = start(&spec).unwrap().wait().unwrap();
    assert_eq!(exit_code(end.status), 0);
    fs::read_to_string(out.join("result")).unwrap()
}
~~~

Replace it with:

~~~rust
    let mut spec = Spec::new(root, &["sh", "-c", &script]);
    spec.volumes = vec![volume(&out)];
    let end = start(&spec).unwrap().wait().unwrap();
    assert_eq!(exit_code(end.status), 0);
    fs::read_to_string(out.join("result")).unwrap()
}

fn volume(source: &Path) -> Volume {
    Volume {
        source: source.into(),
        target: "/out".into(),
        read_only: false,
    }
}
~~~

<!-- edit: runbox/tests/stack.rs -->
~~~rust
    let mut spec = Spec::new(root, &["true"]);
    spec.volumes = vec![(store.join("layers"), "/out".into())];
    let error = start(&spec).err().unwrap().to_string();
~~~

Replace it with:

~~~rust
    let mut spec = Spec::new(root, &["true"]);
    spec.volumes = vec![volume(&store.join("layers"))];
    let error = start(&spec).err().unwrap().to_string();
~~~

<!-- edit: runbox/tests/common/peer.rs -->
~~~rust
//! - `peer ask ADDRESS` says "hello", and prints what comes back, or what went wrong.
~~~

Replace it with:

~~~rust
//! - `peer ask ADDRESS` says "hello", and prints what comes back, or what went wrong.
//! - `peer try NUMBER [ARGUMENT...]` makes a system call, and prints the error's number, or 0.
~~~

<!-- edit: runbox/tests/common/peer.rs -->
~~~rust
        "serve" => serve(&args[2]),
        _ => ask(&args[2]).map(|answer| print!("{answer}")),
~~~

Replace it with:

~~~rust
        "serve" => serve(&args[2]),
        "try" => {
            let mut numbers = args[2..].iter().map(|n| n.parse().unwrap());
            let mut next = || numbers.next().unwrap_or(0);
            // SAFETY: none, and that's the point: whatever it does, the container has to hold.
            let result = unsafe { libc::syscall(next(), next(), next(), next(), next()) };
            let error = io::Error::last_os_error().raw_os_error().unwrap_or(0);
            println!("{}", if result == -1 { error } else { 0 });
            Ok(())
        }
        _ => ask(&args[2]).map(|answer| print!("{answer}")),
~~~

<!-- file: runbox/tests/lock.rs -->
~~~rust
//! What a program in a container can't do any more, and what it still can.

mod common;

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

use libc::{EAFNOSUPPORT, ENOSYS, EPERM, c_long, sock_filter};
use runbox::lock::{KEEP, NEWEST, PROCESSOR, REFUSED, filter};

fn root() -> &'static Path {
    static ROOT: OnceLock<PathBuf> = OnceLock::new();
    ROOT.get_or_init(|| {
        let root = common::fresh_root("lock");
        common::add_programs(&root, &[env!("CARGO_BIN_EXE_peer")]);
        root
    })
}

/// A directory for a volume, with the file `there` in it.
fn volume(name: &str) -> PathBuf {
    let path = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("lock-{name}"));
    let _ = fs::remove_dir_all(&path);
    fs::create_dir_all(path.join("sub")).unwrap();
    fs::write(path.join("there"), "").unwrap();
    path
}

/// The BPF machine, as far as we use it: a program, and what the kernel shows to it.
fn run(program: &[sock_filter], processor: u32, number: u32, arguments: [u64; 2]) -> u32 {
    let mut data = [0; 64];
    data[..4].copy_from_slice(&number.to_ne_bytes());
    data[4..8].copy_from_slice(&processor.to_ne_bytes());
    data[16..24].copy_from_slice(&arguments[0].to_ne_bytes());
    data[24..32].copy_from_slice(&arguments[1].to_ne_bytes());
    let (mut at, mut value) = (0, 0);
    loop {
        let sock_filter { code, jt, jf, k } = program[at];
        at += 1;
        let jump = match code {
            0x20 => {
                let k = k as usize;
                value = u32::from_ne_bytes(data[k..k + 4].try_into().unwrap());
                continue;
            }
            0x06 => return k,
            0x15 => value == k,
            0x25 => value > k,
            0x45 => value & k != 0,
            _ => panic!("instruction {code:#x}"),
        };
        at += if jump { jt } else { jf } as usize;
    }
}

const ALLOW: u32 = 0x7fff_0000;
const KILL: u32 = 0x8000_0000;

/// What the filter answers: 0 for yes, or the number of the error.
fn ask(number: c_long, arguments: [u64; 2]) -> i32 {
    match run(&filter(), PROCESSOR, number as u32, arguments) {
        ALLOW => 0,
        error => {
            assert_eq!(error >> 16, 5, "an error, and nothing else");
            (error & 0xffff) as i32
        }
    }
}

#[test]
fn every_number_gets_the_right_answer() {
    for number in 0..2000 {
        let expected = match number {
            _ if number > NEWEST || number == libc::SYS_clone3 => ENOSYS,
            _ if REFUSED.contains(&number) => EPERM,
            libc::SYS_socket => EAFNOSUPPORT, // family 0 doesn't exist
            _ => 0,
        };
        assert_eq!(ask(number, [0, 0]), expected, "call {number}");
    }
    // On x86, each call has a second number for programs with short pointers.
    assert_eq!(ask(0x4000_0000 | libc::SYS_mount, [0, 0]), ENOSYS);
    assert_eq!(
        run(&filter(), 0x4000_0003, 0, [0, 0]),
        KILL,
        "a 32-bit call"
    );
}

#[test]
fn arguments_count() {
    let thread = (libc::CLONE_VM | libc::CLONE_THREAD | libc::CLONE_SIGHAND) as u64;
    assert_eq!(ask(libc::SYS_clone, [thread, 0]), 0);
    for namespace in [libc::CLONE_NEWUSER, libc::CLONE_NEWNS, libc::CLONE_NEWNET] {
        assert_eq!(ask(libc::SYS_clone, [thread | namespace as u64, 0]), EPERM);
    }
    // The kernel drops the upper half of this argument. A filter that compares all of it, and
    // finds another number, lets it through.
    let tiocsti = libc::TIOCSTI;
    for request in [tiocsti, tiocsti | 1 << 32, libc::TIOCLINUX] {
        assert_eq!(ask(libc::SYS_ioctl, [0, request]), EPERM);
    }
    assert_eq!(ask(libc::SYS_ioctl, [0, libc::TIOCGWINSZ]), 0);
    for (family, expected) in [
        (libc::AF_UNIX, 0),
        (libc::AF_INET6, 0),
        (libc::AF_VSOCK, EAFNOSUPPORT),
        (libc::AF_ALG, EAFNOSUPPORT),
    ] {
        assert_eq!(ask(libc::SYS_socket, [family as u64, 0]), expected);
    }
}

#[test]
fn the_kernel_uses_the_filter() {
    let stream = libc::SOCK_STREAM as c_long;
    // Calls that need no capability. If the kernel would refuse one anyway, it proves nothing.
    let calls = [
        (libc::SYS_unshare, libc::CLONE_NEWUSER as c_long, 0, EPERM),
        (libc::SYS_ptrace, 0, 0, EPERM),
        (libc::SYS_keyctl, 1, 0, EPERM),
        (libc::SYS_io_uring_setup, 1, 0, EPERM),
        (libc::SYS_userfaultfd, 1, 0, EPERM),
        (libc::SYS_syslog, 10, 0, EPERM),
        (
            libc::SYS_socket,
            libc::AF_VSOCK as c_long,
            stream,
            EAFNOSUPPORT,
        ),
        (libc::SYS_clone3, 0, 0, ENOSYS),
        (libc::SYS_getppid, 0, 0, 0),
    ];
    let script: String = calls
        .map(|(call, a, b, _)| format!("peer try {call} {a} {b};"))
        .concat();
    let out = common::sh(root(), &script);
    let answers: Vec<i32> = out.lines().map(|line| line.parse().unwrap()).collect();
    assert_eq!(answers, calls.map(|(.., expected)| expected));
}

#[test]
fn only_a_few_powers_are_left_and_they_cannot_grow() {
    let kept: u64 = KEEP.iter().map(|(number, _)| 1 << number).sum();
    // Not only for the first program, but also for those that it starts.
    let out = common::sh(
        root(),
        "grep -E '^(Cap|NoNewPrivs|Seccomp:)' /proc/self/status",
    );
    let all: Vec<&str> = out.split_whitespace().collect();
    let (none, kept) = (format!("{:016x}", 0), format!("{kept:016x}"));
    let expected = [
        ("CapInh:", &none[..]),
        ("CapPrm:", &kept),
        ("CapEff:", &kept),
        ("CapBnd:", &kept),
        ("CapAmb:", &none),
        ("NoNewPrivs:", "1"),
        ("Seccomp:", "2"),
    ];
    assert_eq!(all, expected.map(|(name, value)| [name, value]).concat());
}

#[test]
fn proc_says_little_and_changes_nothing() {
    let script = "cat /proc/keys /proc/interrupts /proc/timer_list; ls /sys/firmware
        for f in /proc/sys/net/ipv4/ip_forward /proc/sys/kernel/hostname /proc/sysrq-trigger; do
            (echo 1 > $f) 2> /dev/null && echo $f; done; echo end";
    assert_eq!(common::sh(root(), script), "end\n");
    // Without its capabilities it couldn't write there anyway. That's a second lock on the same
    // door, and the lines above would hide it if this one were gone.
    let mounts = common::sh(root(), "cat /proc/self/mountinfo");
    let frozen = |line: &&str| line.contains(" /proc/sys ") && line.contains(" ro,");
    assert_eq!(mounts.lines().filter(frozen).count(), 1, "{mounts}");
}

fn output(options: &[&str], script: &str) -> String {
    let mut rb = Command::new(env!("CARGO_BIN_EXE_rb"));
    rb.arg("run").args(options).arg(root());
    let out = rb.args(["sh", "-c", script]).output().unwrap();
    String::from_utf8(out.stdout).unwrap()
}

const WRITE: &str = "for d in / /etc /tmp /run /dev/shm /v; do
    (echo x > $d/new) 2> /dev/null && echo $d; done; rm -f /new /etc/new /tmp/new /v/new";

#[test]
fn a_read_only_root_leaves_a_few_places() {
    let volume = format!("{}:/v", volume("rw").display());
    let out = output(&["--read-only", "--volume", &volume], WRITE);
    assert_eq!(out, "/tmp\n/run\n/dev/shm\n/v\n");
}

#[test]
fn a_volume_can_be_read_only_with_everything_below_it() {
    let path = volume("ro");
    let volume = format!("{}:/v:ro", path.display());
    let out = output(
        &["--volume", &volume],
        "ls /v; echo x > /v/new; rm /v/there",
    );
    assert_eq!(out, "sub\nthere\n");
    assert!(path.join("there").exists() && !path.join("new").exists());
    // Another file system may be mounted inside the volume. That takes a mount, so this `rb`
    // runs in a world where we may make one.
    let script = "mount -t tmpfs below $0/sub && touch $0/sub/seen
        exec $1 run --volume $0:/v:ro $2 sh -c 'ls /v/sub; echo x > /v/sub/new && echo written'";
    let mut unshare = Command::new("unshare");
    unshare.args(["-rm", "sh", "-c", script]).arg(&path);
    let out = unshare
        .arg(env!("CARGO_BIN_EXE_rb"))
        .arg(root())
        .output()
        .unwrap();
    assert_eq!(String::from_utf8_lossy(&out.stdout), "seen\n", "{out:?}");
}
~~~

~~~bash
lab/scope.sh cargo test --manifest-path runbox/Cargo.toml
~~~

<!-- run: cargo fmt --manifest-path runbox/Cargo.toml --check && cargo clippy --quiet --manifest-path runbox/Cargo.toml --all-targets -- -D warnings && lab/scope.sh cargo test --manifest-path runbox/Cargo.toml -->

`run` is the kernel's BPF machine, in twenty lines, because our filter uses only five kinds of instruction. With it, a test asks the filter about 2,000 numbers in a moment, and about processors that you don't have. But it can't know if the *kernel* understands the program as we do. So `the_kernel_uses_the_filter` makes nine real calls. I chose eight that need no capability. My first list had `fsopen` in it, and that proved nothing: without the filter, the kernel refuses it too, because the capability is gone. A test must be able to tell who said no.

The end of `proc_says_little_and_changes_nothing` is there for the same reason. I removed the read-only mounts, and the test still passed: the capability to write there was gone already. Two locks on one door, and if you only try the handle, you never notice that one of them is broken.

## Measure it

**Does anything still run?** On the reference machine these all did, in the box and with this filter: Redis 7 and 8, Node.js 22 with worker threads, child processes and a web server, a Go program, a Haskell program, Perl with threads, `apt` and `tar`. A lock that breaks ordinary programs gets switched off by the second week.

**What does it cost?** Two million calls of each kind, in the same container with and without the filter:

| Call | Without | With |
|---|---|---|
| `getppid` | 350 ns | 410 ns |
| `read`, one byte | 460 ns | 520 ns |
| `ioctl`, where the filter checks an argument | 480 ns | 580 ns |

The filter has over a hundred instructions, and still costs `getppid` only 60 ns. When you install it, the kernel works out for which numbers the answer is always yes, and doesn't run the program for those at all. `ioctl` depends on an argument, so it does run there.

## Break it

**Say no in the wrong way.** In `filter`, change the answer for `clone3` from `unknown` to `refuse`. Both are a no. Build it, and run a server that starts a thread for each client:

~~~bash
lab/rootfs.sh ./rootfs $PWD/runbox/target/debug/peer
$rb run ./rootfs sh -c 'peer serve 127.0.0.1:80 & sleep 0.3; peer ask 127.0.0.1:80; sleep 0.3'
~~~

~~~text
ready

thread 'main' (2) panicked at …/library/std/src/thread/functions.rs:131:29:
failed to spawn thread: Os { code: 1, kind: PermissionDenied, message: "Operation not permitted" }
note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace
Connection reset by peer (os error 104)
~~~

It can't start a thread any more. The C library asked for `clone3` and heard "not permitted", so it gave up. This happened to very many people in 2021. A new version of the C library began to use `clone3`, and Docker's filter, which didn't know it, said "not permitted". New images failed on old Dockers, with this message, and nobody thought of the filter.

**Forget the machine.** Change the second instruction so that both jumps skip one: `jump(BPF_JEQ, PROCESSOR, 1, 1)`. Everything works as before. Which test finds it, and could you have found it by using the container?

Put both back.

## What it can't do yet

- **Every program gets the same lock.** A web server needs far fewer calls than we allow. Tools exist that watch a program and write its own filter. The risk is the call that it makes only on the 29th of February.
- **There's no Landlock and no AppArmor profile.** They restrict *which files* a program may open, and they'd be the next locks.
- **You can't debug in it.** `strace` and `gdb` need `ptrace`.
- **A hole in the kernel itself**, in a call that we allow, is still a way out. People who can't accept that put a small virtual machine around each container.

## Check it

- 78 tests pass, and `lock.rs` has seven of them.
- `dmesg`, `unshare` and `umount` fail in a container, and Redis still answers.
- You can say why covering `/proc/keys` is useless without taking capabilities away.
- You can explain why "not permitted" was the wrong answer for `clone3`.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| Everything works, but `/proc/self/status` says `NoNewPrivs: 0` | The step is missing, and the kernel doesn't complain about it |
| `couldn't filter its system calls: Invalid argument` | A jump leads past the end of the program, or there's no `return` at the end |
| The container ends at once, with exit code 159 | The filter killed it: 128 and signal 31. It checks for the wrong processor |
| A program says `Operation not permitted`, and you don't know which call | `strace -f $rb run …` from outside shows it. The call ends with `EPERM`, and no other trace of it |
| `couldn't make the root read-only: Operation not permitted` | That step comes after the filter, which refuses it |
| `su: can't set groups` | You have one user and one group. That's lesson 01's `setgroups`, and not the lock |

Next: [Break out of weakened copies](09-break-out-of-weakened-copies.md).

Read more: [seccomp(2)](https://man7.org/linux/man-pages/man2/seccomp.2.html) and [capabilities(7)](https://man7.org/linux/man-pages/man7/capabilities.7.html). Docker publishes [its filter and the reasons for it](https://docs.docker.com/engine/security/seccomp/).
