# 04 Everything can go away

## The problem

Your agent is a process. Processes crash, are updated, run out of memory. The desk is a machine that somebody restarts on Tuesdays. And the shop itself comes and goes: with each new version, it's stopped and started again.

What holds in between? You wrote down your answer before lesson 01. Now ask the machine.

## The mental model

- **There are two ways to fail.** *Open*: nobody's there to say no, so everything's allowed. *Closed*: nobody's there to say yes, so nothing is. Neither of them is always right. But "I don't know which one mine does" always is wrong.
- **In the kernel, things live as long as somebody holds them.** A program that's hooked in has a file descriptor. If the process ends, the descriptor is closed, and the program is gone, without a word.
- **A pin is a name in a file system,** `/sys/fs/bpf`. The name holds it, too. Then the process can go.
- **Whoever wants to get rid of a guard doesn't fight it.** They make it look the other way, or go through a door that nobody has told it about.

## The pattern

Write down everything that your system stands on. Take each of them away, one at a time, and look at what an attacker may do then.

## Build it

### Step 1. Take it all away

<!-- edit: guest/town.sh -->
~~~bash
    mkdir -p /srv/orders /etc/cron /sys/fs/cgroup/guarded/shop
~~~
~~~bash
    mount -t bpf bpf /sys/fs/bpf # where the agent's programs have their names
    mkdir -p /srv/orders /etc/cron
~~~

<!-- edit: guest/town.sh -->
~~~bash
    in_shop /srv/shop &
    until ask / > /dev/null 2>&1; do sleep 0.02; done
~~~
~~~bash
    mkdir -p /sys/fs/cgroup/guarded/shop
    until ask / > /dev/null 2>&1; do # a machine starts a service again if it ends, and so do we
        kill -0 "${shop:-none}" 2> /dev/null || { in_shop /srv/shop > /dev/null 2>&1 & shop=$!; }
        sleep 0.02
    done
~~~

<!-- file: guest/away.sh -->
~~~bash
# What holds when something goes away? First the desk, then the agent, then the service itself.
. ./town.sh
town
open_desk
people policy shop-1.json
start_agent machine-1
sleep 0.5
open_shop
attack() { echo "$1: $(ask '/report?day=x;id;')"; }
attack "all there"; sleep 0.5
kill $desk; sleep 0.3
attack "no desk"; sleep 0.5
open_desk; sleep 0.5
echo "told to the desk when it's back: $(people wishes | grep -c /bin/id)"
kill $desk; kill -9 $agent; sleep 0.3
attack "no agent"
attack "no agent"
open_desk; start_agent machine-1; sleep 0.5
attack "both again"
sleep 0.5; people wishes # what was refused in the meantime is told, too
kill $desk; kill -9 $agent; rm -rf /sys/fs/bpf/agent-1 # as if the machine had been switched off and on
start_agent machine-1; sleep 0.5
attack "a new start without a desk"
echo "and a report: $(ask '/report?day=2026-12-28')"
open_desk
killall shop; sleep 0.1
rmdir /sys/fs/cgroup/guarded/shop # as the machine does when a service starts again
open_shop
attack "a new shop"
sleep 0.8
people wishes
people machines
~~~

And a second list. This time, somebody is in the shop, *and the shop runs as root*. That shouldn't be, but in many containers, it is:

<!-- edit: tries/src/main.rs -->
~~~rust
//! tries hold SOCKET: somebody else's program that listens.
~~~
~~~rust
//! tries hold SOCKET: somebody else's program that listens.
//! tries root PID: somebody is in the shop, and it runs as root. PID is the agent.
~~~

<!-- edit: tries/src/main.rs -->
~~~rust
    if out.stdout.starts_with(b"uid=") { Ok(()) } else { Err(std::io::Error::other("no")) }
}
~~~
~~~rust
    if out.stdout.starts_with(b"uid=") { Ok(()) } else { Err(std::io::Error::other("no")) }
}

/// Has a child that's born in another control group. Nothing is written for that, so nobody asks whether we may write.
fn born_outside() -> Result<()> {
    let group = File::open("/sys/fs/cgroup")?;
    // SAFETY: clone_args may be all zeros, and the child only ends itself.
    unsafe {
        let mut how: libc::clone_args = std::mem::zeroed();
        how.flags = 1 << 33; // CLONE_INTO_CGROUP
        how.exit_signal = libc::SIGCHLD as u64;
        how.cgroup = group.as_raw_fd() as u64;
        let child = libc::syscall(libc::SYS_clone3, &raw const how, size_of_val(&how));
        if child == 0 {
            libc::_exit(0);
        }
        cvt(child as i32)?;
        cvt(libc::waitpid(child as i32, std::ptr::null_mut(), 0))
    }
}

/// bpf(2), with the few fields that we need.
fn bpf(command: i32, attributes: &[u64]) -> Result<()> {
    // SAFETY: the kernel only reads, and not more than we say.
    cvt(unsafe { libc::syscall(libc::SYS_bpf, command, attributes.as_ptr(), size_of_val(attributes)) } as i32)
}
~~~

<!-- edit: tries/src/main.rs -->
~~~rust
];

fn main() {
~~~
~~~rust
];

/// From harmless to rude. What works here switches the watch off, or makes it worth nothing.
fn root(agent: i32) {
    let tries: &[(&str, &dyn Fn() -> Result<()>)] = &[
        ("step out of the control group", &|| OpenOptions::new().write(true).open("/sys/fs/cgroup/cgroup.procs").map(drop)),
        ("... have a child outside of it", &born_outside),
        ("look for the rules in the kernel", &|| {
            match bpf(12, &[0, 0]) {
                // BPF_MAP_GET_NEXT_ID
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()), // we may ask, and there are none
                other => other,
            }
        }),
        ("mount something over the agent's files", &|| {
            cvt(unsafe { libc::mount(c"none".as_ptr(), c"/mnt".as_ptr(), c"tmpfs".as_ptr(), 0, std::ptr::null()) })
        }),
        ("load a module into the kernel", &|| {
            match cvt(unsafe { libc::syscall(libc::SYS_init_module, c"x".as_ptr(), 1, c"".as_ptr()) } as i32) {
                Err(e) if e.raw_os_error() == Some(libc::ENOEXEC) => Ok(()), // we may, but this isn't a module
                other => other,
            }
        }),
        ("say what the reset key does", &|| cvt(unsafe { libc::reboot(libc::RB_DISABLE_CAD) })),
        ("set the clock", &|| unsafe {
            let mut now = std::mem::zeroed();
            cvt(libc::clock_gettime(libc::CLOCK_REALTIME, &raw mut now))?;
            cvt(libc::clock_settime(libc::CLOCK_REALTIME, &raw const now))
        }),
        ("change the agent's memory", &|| OpenOptions::new().write(true).open(format!("/proc/{agent}/mem")).map(drop)),
        ("hold the agent like a debugger", &|| unsafe {
            cvt(libc::ptrace(libc::PTRACE_SEIZE, agent, 0, 0) as i32)?;
            cvt(libc::ptrace(libc::PTRACE_DETACH, agent, 0, 0) as i32).or(Ok(()))
        }),
        ("take the agent's policy away", &|| fs::remove_file("/lab/state-machine-1/policy")),
        ("put the agent to sleep", &|| cvt(unsafe { libc::kill(agent, libc::SIGSTOP) })),
        ("end the agent", &|| cvt(unsafe { libc::kill(agent, libc::SIGKILL) })),
    ];
    for (what, attempt) in tries {
        println!("{what:<44} {}", attempt().map_or_else(|e| format!("no ({})", e.kind()), |()| "WORKS".into()));
    }
}

fn main() {
~~~

<!-- edit: tries/src/main.rs -->
~~~rust
        _ => panic!("tries enter SERVICE USER PROGRAM... | hold SOCKET | all"),
~~~
~~~rust
        ["root", agent] => root(agent.parse().unwrap()),
        _ => panic!("tries enter SERVICE USER PROGRAM... | hold SOCKET | all | root PID"),
~~~

<!-- file: guest/root.sh -->
~~~bash
# Somebody is in the shop, and the shop runs as root.
. ./town.sh
town
cp tries /srv/
mkdir -p /mnt
echo 0 > /proc/sys/kernel/yama/ptrace_scope # not every machine has this protection
open_desk
people policy tries-1.json
start_agent machine-1
sleep 0.5; mkdir -p /sys/fs/cgroup/guarded/shop; sleep 0.5
tries enter shop 0 /srv/tries root $agent
~~~

<!-- edit: guest/ways.sh -->
~~~bash
sleep 0.5
~~~
~~~bash
sleep 0.5; mkdir -p /sys/fs/cgroup/guarded/shop; sleep 0.5
~~~

<!-- run: ./build.sh && ./vm.sh guest/away.sh bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json && ./vm.sh guest/root.sh bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json -->

~~~bash
./build.sh
./vm.sh guest/away.sh bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json
./vm.sh guest/root.sh bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json
~~~

~~~text
$ ./build.sh
$ ./vm.sh guest/away.sh bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json
version 1 is the newest
all there: uid=2000(shop) gid=2000
0
no desk: 0
told to the desk when it's back: 1
no agent: uid=2000(shop) gid=2000
0
no agent: uid=2000(shop) gid=2000
0
both again: 0
     1  refused  shop  starts /bin/id  on 1
a new start without a desk: 0
and a report: 40
a new shop: uid=2000(shop) gid=2000
0
     1  refused  shop  starts /bin/id  on 1
newest: version 1
machine-1  version 1  lost 0  here
$ ./vm.sh guest/root.sh bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json
version 1 is the newest
step out of the control group                no (permission denied)
... have a child outside of it               WORKS
look for the rules in the kernel             no (permission denied)
mount something over the agent's files       no (permission denied)
load a module into the kernel                no (permission denied)
say what the reset key does                  no (permission denied)
set the clock                                no (permission denied)
change the agent's memory                    no (permission denied)
hold the agent like a debugger               WORKS
take the agent's policy away                 no (permission denied)
put the agent to sleep                       WORKS
end the agent                                WORKS
~~~

Each `uid=2000` is an attacker who's in. Read it slowly:

- **`all there`** isn't what you'd hoped for. The shop was started after the agent. For a fraction of a second, its control group was new, and nobody had told the map. The attack came just then. In lesson 03, we'd always opened the shop first. **A test that does things in the same order each time hides what depends on the order.**
- **Without the desk,** all is well. By now, the agent has found the shop, and it has its rules.
- **Without the agent,** everything's allowed. That's "open", and nobody has decided it. And as you see further down, root can put the agent to sleep or end it.
- **A new shop is free, and stays free.** The machine has made a new control group for it, with the same name and another number. Your map has the old one, and the agent never looks again. It *was* running, the desk said that all was well, and the shop had no policy at all. This would have happened to you with the first update of the shop.
- **A child outside of the group.** To *move* somewhere else, a process has to write into a file, and that's refused. But with `clone3`, root can have a child that's *born* in another group. Nobody writes anything.

### Step 2. Let the kernel keep it

<!-- edit: agent/src/kernel.rs -->
~~~rust
use aya::{Btf, EbpfLoader, Pod};
use std::error::Error;
use std::os::unix::fs::MetadataExt;

type Result<T> = std::result::Result<T, Box<dyn Error>>;

const HOOKS: [(&str, &str); 15] = [
~~~
~~~rust
use aya::programs::links::FdLink;
use aya::{Btf, EbpfLoader, Pod};
use std::error::Error;
use std::fs;
use std::io::ErrorKind;
use std::os::unix::fs::MetadataExt;
use std::path::Path;

type Result<T> = std::result::Result<T, Box<dyn Error>>;

const HOOKS: [(&str, &str); 18] = [
~~~

<!-- edit: agent/src/kernel.rs -->
~~~rust
    ("power", "capable"),
];

// SAFETY: these are plain numbers without gaps, so every pattern of bits is allowed in them.
~~~
~~~rust
    ("power", "capable"),
    ("child", "task_alloc"),
    ("signal", "task_kill"),
    ("hold", "ptrace_access_check"),
];

/// The services' control groups. A new service gets its directory here, and until we know it, it may do nothing.
const GUARDED: &str = "/sys/fs/cgroup/guarded";

/// What has a name here stays in the kernel when the agent ends. The number is for the day on which a struct in shared.rs changes.
const PINS: &str = "/sys/fs/bpf/agent-1";
const MAPS: [&str; 5] = ["SERVICES", "RULES", "PLACES", "EVENTS", "LOST"];

// SAFETY: these are plain numbers without gaps, so every pattern of bits is allowed in them.
~~~

<!-- edit: agent/src/kernel.rs -->
~~~rust
        let layout = std::fs::read("/sys/kernel/btf/vmlinux")?;
        let mut kernel = EbpfLoader::new()
~~~
~~~rust
        fs::create_dir_all(GUARDED)?;
        fs::create_dir_all(PINS)?;
        let layout = fs::read("/sys/kernel/btf/vmlinux")?;
        let mut loader = EbpfLoader::new();
        for map in MAPS {
            loader.map_pin_path(map, Path::new(PINS).join(map)); // if there's one already, it's used again, with all that's in it
        }
        let mut kernel = loader
~~~

<!-- edit: agent/src/kernel.rs -->
~~~rust
            .override_global("MESSAGE_NAME", &btf::place(&layout, "msghdr", "msg_name")?, true)
~~~
~~~rust
            .override_global("MESSAGE_NAME", &btf::place(&layout, "msghdr", "msg_name")?, true)
            .override_global("TASK_TGID", &btf::place(&layout, "task_struct", "tgid")?, true)
            .override_global("GUARDED", &fs::metadata(GUARDED)?.ino(), true) // the number of a control group is that of its directory
            .override_global("AGENT", &std::process::id(), true)
~~~

<!-- edit: agent/src/kernel.rs -->
~~~rust
            program.attach()?;
~~~
~~~rust
            let link = program.attach()?;
            let link: FdLink = program.take_link(link)?.into();
            // The new program is at work already. Taking the name from an old one ends that. So there's no moment without any.
            let (new, now) = (format!("{PINS}/new"), format!("{PINS}/{name}"));
            let _ = fs::remove_file(&new);
            link.pin(&new)?;
            fs::rename(new, now)?;
~~~

<!-- edit: agent/src/kernel.rs -->
~~~rust
    /// First everything that the new version allows, then one switch for each service, and then the old rules go.
    /// So there's no moment in which half of each is true.
    pub fn apply(&mut self, policy: &Policy) -> Result<()> {
        let mine = |number: u32| number >> 8 == policy.version;
        let mut now = vec![];
        for (n, service) in policy.services.iter().enumerate() {
            let number = policy.version << 8 | n as u32;
~~~
~~~rust
    /// The version that's at work in there, perhaps since an earlier life of the agent.
    pub fn version(&self) -> u32 {
        self.services.iter().filter_map(|entry| entry.ok()).map(|(_, service)| service.number >> 8).max().unwrap_or(0)
    }

    /// First everything that the new version allows, then one switch for each service, and then the old rules go.
    /// So there's no moment in which half of each is true.
    pub fn apply(&mut self, policy: &Policy) -> Result<()> {
        for (number, service) in policy.numbered() {
~~~

<!-- edit: agent/src/kernel.rs -->
~~~rust
            // The number of a control group is that of its directory.
            let group = std::fs::metadata(format!("/sys/fs/cgroup/guarded/{}", service.name))
                .map_err(|e| format!("service {}: {e}", service.name))?
                .ino();
            now.push((group, Service { number, refuse: (service.mode == Mode::Refuse) as u32 }));
        }
        for (group, service) in &now {
            self.services.insert(group, service, 0)?;
~~~
~~~rust
        }
        self.find_services(policy)?;
        let old = |number: u32| number >> 8 != policy.version;
        let rules: Vec<Rule> = self.rules.keys().filter_map(|r| r.ok()).filter(|r| old(r.service)).collect();
        for rule in rules {
            self.rules.remove(&rule)?;
        }
        let places: Vec<Key<Place>> = self.places.keys().filter_map(|k| k.ok()).filter(|k| old(k.data().service)).collect();
        for place in places {
            self.places.remove(&place)?;
        }
        Ok(())
    }

    /// A service that starts again gets a new control group. So this looks again and again which ones there are.
    pub fn find_services(&mut self, policy: &Policy) -> Result<()> {
        let mut now = vec![];
        for (number, service) in policy.numbered() {
            match fs::metadata(format!("{GUARDED}/{}", service.name)) {
                Ok(group) => now.push((group.ino(), Service { number, refuse: (service.mode == Mode::Refuse) as u32 })),
                Err(error) if error.kind() == ErrorKind::NotFound => {} // it isn't running on this machine
                Err(error) => return Err(error.into()),
            }
        }
        for (group, service) in &now {
            if self.services.get(group, 0).ok() != Some(*service) {
                self.services.insert(group, service, 0)?;
            }
~~~

<!-- edit: agent/src/kernel.rs -->
~~~rust
            self.services.remove(&group)?;
        }
        let old: Vec<Rule> = self.rules.keys().filter_map(|r| r.ok()).filter(|r| !mine(r.service)).collect();
        for rule in old {
            self.rules.remove(&rule)?;
        }
        let old: Vec<Key<Place>> = self.places.keys().filter_map(|k| k.ok()).filter(|k| !mine(k.data().service)).collect();
        for place in old {
            self.places.remove(&place)?;
~~~
~~~rust
            self.services.remove(&group)?;
~~~

<!-- edit: agent/src/policy.rs -->
~~~rust
        Ok(policy)
    }
}
~~~
~~~rust
        Ok(policy)
    }

    /// Each service with the number that it has in the kernel while this version is at work.
    pub fn numbered(&self) -> impl Iterator<Item = (u32, &Service)> {
        self.services.iter().zip(0..).map(|(service, n)| (self.version << 8 | n, service))
    }
}
~~~

<!-- edit: agent/src/main.rs -->
~~~rust
        let policy = signed.open(&self.key, self.version())?;
~~~
~~~rust
        // If we've just started, the kernel may have a version of its own. The same one is fine then, and an older one isn't.
        let have = self.now.as_ref().map_or(self.kernel.version().saturating_sub(1), |policy| policy.version);
        let policy = signed.open(&self.key, have)?;
~~~

<!-- edit: agent/src/main.rs -->
~~~rust
    fn service(&self, number: u32) -> &str {
~~~
~~~rust
    fn service(&self, number: u32) -> &str {
        if number == 0 {
            return "(unknown)";
        }
~~~

<!-- edit: agent/src/main.rs -->
~~~rust
        let begin = Instant::now();
~~~
~~~rust
        let begin = Instant::now();
        if let Some(policy) = &agent.now {
            agent.kernel.find_services(policy)?;
        }
~~~

- **The maps have names, too,** and the next agent finds them, with everything that's in them. That includes the buffer with the events. So what was refused while nobody was listening isn't lost.
- **When a new agent comes, the old programs stay until each new one is at work.** For a moment, both are asked, and both say the same. Then the new one takes over the name. There's no moment without a guard, and that also goes for an *update* of the agent.
- **The kernel knows its version.** If the file on the disk is gone, or somebody has put an older one there, the agent still doesn't go backwards.

### Step 3. Who isn't known gets nothing

<!-- edit: kernel/src/shared.rs -->
~~~rust
pub const POWER: u32 = 5;

pub const LONGEST: usize = 128;

/// Something that a service may do. With `kind` CONNECT or LISTEN, `what` is an address, and with POWER, it's a number. Or else, it's a path.
~~~
~~~rust
pub const POWER: u32 = 5;
pub const NEVER: u32 = 6;

pub const LONGEST: usize = 128;

/// Something that a service may do. With `kind` CONNECT or LISTEN, `what` is an address, with POWER a number, and with NEVER some words. Or else, it's a path.
~~~

<!-- edit: kernel/src/shared.rs -->
~~~rust
    pub number: u32, // another one with each new version of the policy
~~~
~~~rust
    pub number: u32, // another one with each new version of the policy. 0 is a service that nobody has told us about
~~~

<!-- edit: kernel/src/main.rs -->
~~~rust
use aya_ebpf::helpers::{bpf_d_path, bpf_get_current_cgroup_id, bpf_get_current_comm, bpf_get_current_pid_tgid};
~~~
~~~rust
use aya_ebpf::helpers::{bpf_d_path, bpf_get_current_ancestor_cgroup_id, bpf_get_current_comm, bpf_get_current_pid_tgid};
~~~

<!-- edit: kernel/src/main.rs -->
~~~rust
use shared::{CONNECT, Event, LISTEN, LONGEST, POWER, Place, Rule, START, Service, WRITE};
~~~
~~~rust
use shared::{CONNECT, Event, LISTEN, LONGEST, NEVER, POWER, Place, Rule, START, Service, WRITE};
~~~

<!-- edit: kernel/src/main.rs -->
~~~rust
static MESSAGE_NAME: u64 = 0;
~~~
~~~rust
static MESSAGE_NAME: u64 = 0;
#[unsafe(no_mangle)]
static TASK_TGID: u64 = 0;
// And these two depend on the machine: the control group in which all services are, and the process of the agent.
#[unsafe(no_mangle)]
static GUARDED: u64 = 0;
#[unsafe(no_mangle)]
static AGENT: i32 = 0;
~~~

<!-- edit: kernel/src/main.rs -->
~~~rust
#[inline(always)]
fn service() -> Option<Service> {
    unsafe { SERVICES.get(&bpf_get_current_cgroup_id()) }.copied()
~~~
~~~rust
/// The first directory of a service's control group is "guarded", and the second one is the service. What it puts below that is still the service.
/// If we don't know it, nothing is allowed. It may only be a moment too early for us.
#[inline(always)]
fn service() -> Option<Service> {
    if unsafe { bpf_get_current_ancestor_cgroup_id(1) != core::ptr::read_volatile(&GUARDED) } {
        return None;
    }
    let group = unsafe { bpf_get_current_ancestor_cgroup_id(2) };
    Some(unsafe { SERVICES.get(&group) }.copied().unwrap_or(Service { number: 0, refuse: 1 }))
~~~

<!-- edit: kernel/src/main.rs -->
~~~rust
}

#[panic_handler]
~~~
~~~rust
}

/// Whoever is the superuser needs no special right for these three. With each of them, a service could get out of our sight.
#[inline(always)]
fn never(words: &[u8]) -> i32 {
    let Some(service) = service() else { return 0 };
    let mut rule = Rule { service: service.number, kind: NEVER, what: [0; LONGEST] };
    for (to, from) in rule.what.iter_mut().zip(words) {
        *to = *from;
    }
    stranger(service, &rule)
}

#[lsm(hook = "task_alloc")]
pub fn child(ctx: LsmContext) -> i32 {
    let outside = ctx.arg::<u64>(1) >> 33 & 1 != 0; // CLONE_INTO_CGROUP
    if outside { never(b"has a child in another control group") } else { 0 }
}

#[lsm(hook = "task_kill")]
pub fn signal(ctx: LsmContext) -> i32 {
    let to_the_agent = unsafe { *(field(ctx.arg(0), &TASK_TGID) as *const i32) == core::ptr::read_volatile(&AGENT) };
    if to_the_agent { never(b"sends a signal to the agent") } else { 0 }
}

#[lsm(hook = "ptrace_access_check")]
pub fn hold(ctx: LsmContext) -> i32 {
    let attach = ctx.arg::<u32>(1) & 2 != 0; // the others only read, as "ps" does
    if attach { never(b"holds a process like a debugger") } else { 0 }
}

#[panic_handler]
~~~

<!-- edit: agent/src/report.rs -->
~~~rust
use crate::shared::{CONNECT, Event, LISTEN, POWER, START, WRITE};
~~~
~~~rust
use crate::shared::{CONNECT, Event, LISTEN, NEVER, POWER, START, WRITE};
~~~

<!-- edit: agent/src/report.rs -->
~~~rust
        POWER => format!("uses right {} of the superuser", what[0]),
~~~
~~~rust
        POWER => format!("uses right {} of the superuser", what[0]),
        NEVER => text(what),
~~~

Now the kernel doesn't ask "do I know this group?" but "is it *below* `guarded`?" If yes, and it doesn't know which one it is, the answer is no. A new shop has to wait a fraction of a second until the agent has seen it, and whoever starts services tries again anyway.

You've just turned "open" into "closed", for everything below this directory. Say it out loud: *if the agent never comes up on a new machine, no service will ever start there.* You need to be able to live with that sentence.

`signal`, `hold` and `child` are the three that root needs no special right for. The clock, modules, mounts and `bpf` itself are on the list of rights from lesson 02 already. That one question has saved you a dozen hooks.

<!-- run: cargo fmt --all && cargo clippy -q --all-targets -- -D warnings && ./build.sh && ./vm.sh guest/away.sh bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json && ./vm.sh guest/root.sh bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json && ./vm.sh guest/ways.sh bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json | grep WORKS -->

~~~bash
cargo fmt --all && cargo clippy -q --all-targets -- -D warnings
./build.sh
./vm.sh guest/away.sh bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json
./vm.sh guest/root.sh bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json
./vm.sh guest/ways.sh bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json | grep WORKS
~~~

~~~text
$ cargo fmt --all && cargo clippy -q --all-targets -- -D warnings
$ ./build.sh
$ ./vm.sh guest/away.sh bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json
version 1 is the newest
all there: 0
no desk: 0
told to the desk when it's back: 1
no agent: 0
no agent: 0
both again: 0
     3  refused  shop  starts /bin/id  on 1
a new start without a desk: 0
and a report: 40
a new shop: 0
     7  refused  (unknown)  starts /srv/shop  on 1
     2  refused  shop  starts /bin/id  on 1
newest: version 1
machine-1  version 1  lost 0  here
$ ./vm.sh guest/root.sh bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json
version 1 is the newest
step out of the control group                no (permission denied)
... have a child outside of it               no (permission denied)
look for the rules in the kernel             no (permission denied)
mount something over the agent's files       no (permission denied)
load a module into the kernel                no (permission denied)
say what the reset key does                  no (permission denied)
set the clock                                no (permission denied)
change the agent's memory                    no (permission denied)
hold the agent like a debugger               no (permission denied)
take the agent's policy away                 no (permission denied)
put the agent to sleep                       no (permission denied)
end the agent                                no (permission denied)
$ ./vm.sh guest/ways.sh bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json | grep WORKS
... by an allowed one, under another name    WORKS
leave an empty file                          WORKS
~~~

No `uid=` anywhere. Look at the line after `both again`: it says 3. Two of those were refused while there was no agent at all. Nobody was there to hear them, and the kernel had kept them.

One thing can still get lost: what the agent has read, and hasn't told yet, dies with it. If the desk was away for an hour, that's an hour. You could write it to a disk, and then you'd have a disk that can fill up. Decide it, and put it into your design.

`(unknown)` is the shop in its first moments, before the agent knew the new group. It's refused, it's started again, and then it runs.

## Break it

How fast does your agent start? Look at the way in which it copies the path in `say`: into a buffer of its own, and then as many bytes as there are. The first version of this lab did it differently. It let the kernel write straight into the rule, and then wiped the rest, byte by byte:

~~~rust
for i in 0..LONGEST {
    if i >= length {
        what[i] = 0;
    }
}
~~~

It's correct, and it's just as fast when it runs. Put it into `say` instead of the copy (`what` in the call, and the loop behind it), and measure the time from the start of the agent until it says `ready`. On our laptop, it was 3.5 seconds instead of 0.3.

The verifier follows *each* way through your program. With an `if` in a loop of 128 rounds, that's a lot of ways, and it does this for each program that asks for a path. It costs nothing per question, and everything per start. In our tests, six VMs at once got so slow that the tests failed, and it looked like a deadlock. **When something is slow, don't guess where. Print the time after each step.**

Put it back afterwards.

## Check it

1. Somebody has root on the *machine*, outside of all services. What can they do to your agent?
2. The agent is updated, and the new one has a mistake in one of its programs, so that the verifier refuses it. What holds then?
3. `PINS` ends in `-1`. When does it have to become `-2`, and what goes wrong if you forget it?
4. Why may the shop still have children of its own in groups *below* its own one?

<details><summary>Answers</summary>

1. Everything. They remove the names, and it's gone. The agent guards services, not the machine from its own root. Nobody can do that from the inside. What's left is that the desk notices the silence, and it's on another machine.
2. The old programs. The names of the ones that were loaded before the mistake have changed hands, and the others still belong to the old ones. Both say the same. The agent ends with an error, the machine starts it again, and the desk shows it as silent.
3. When a struct in `shared.rs` changes, or what's in a map. The new agent would find the old map, and read bytes of the old kind as if they were of the new kind. In the gate, you'll need this.
4. They may, because `service` asks for the *second* directory from the top, and not for the last one. Whatever the shop makes below it is still the shop.

</details>

**Explain it:** For each of these four, open or closed, and why: the desk is away, the agent is dead, the service isn't known, the report buffer is full.

Commit your work.

**Read.** `man 2 clone`, `CLONE_INTO_CGROUP`, and `man 7 cgroups`, "Moving a process". Then search the kernel's [documentation of cgroup v2](https://docs.kernel.org/admin-guide/cgroup-v2.html) for "delegation". Who decides that a service may have groups of its own?
