# 01 A policy in the kernel

## The problem

Think of the shop. On a normal day, it starts a shell, `cat` and `wc`. It connects to its database. It writes to one directory. That's all it will ever do, until somebody writes a new version.

And still, it *could* do everything that its user may do: start any of 300 programs, connect to any address, write wherever there's room. Whoever gets into the shop has all of that for free.

## The mental model

- **A list of what's bad never ends.** A list of what a service needs is short, and you can finish it.
- **The kernel asks before it acts.** At more than 200 places, it asks its security modules: "may this happen?" Your program can be one of them. If it answers with a number below zero, it doesn't happen.
- **Who's asking?** A pid is of no use, because a service has many and they change. The user is better, but root is root. The **control group** is what the machine puts a service into when it starts, and all its children are born there.
- **Decide in the kernel, explain outside.** The part that says no has to be small and quick, and it may not wait for anybody. Reading files, talking to the network and writing sentences are for the other half.

## The pattern

A map from the control group to the service. A second map with everything that a service may do. A question from the kernel is a look into the first, then into the second. What isn't there is refused.

## Build it

### Step 1. What the two halves tell each other

<!-- file: kernel/src/shared.rs -->
~~~rust
//! What the two halves tell each other. Both compile this file, so they always agree.

pub const START: u32 = 1;
pub const CONNECT: u32 = 2;
pub const WRITE: u32 = 3;

pub const LONGEST: usize = 128;

/// Something that a service may do. With `kind` CONNECT, `what` is an address, or else a path.
#[repr(C)]
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Rule {
    pub service: u32,
    pub kind: u32,
    pub what: [u8; LONGEST],
}

/// A directory in which a service may write. The kernel looks for the longest one that fits.
#[repr(C)]
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Place {
    pub service: u32,
    pub path: [u8; LONGEST],
}

#[repr(C)]
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Service {
    pub number: u32, // another one with each new version of the policy
    pub refuse: u32, // 0: only watch
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct Event {
    pub time: u64, // nanoseconds since the machine has started
    pub refused: u32,
    pub pid: u32,
    pub uid: u32,
    pub unused: u32,
    pub name: [u8; 16], // of the program that asks
    pub rule: Rule,     // the one that's missing
}
~~~

A rule has 136 bytes, and all of them count: the kernel compares them one by one. So what comes after the end of a path must be zeros, *always*. Otherwise, the same path would be two different rules.

### Step 2. The half that says no

<!-- file: kernel/src/main.rs -->
~~~rust
//! Runs inside the kernel, where it decides about programs, files and connections. If a service has a policy, everything that isn't in it is refused.
#![no_std]
#![no_main]
#![allow(static_mut_refs)]

mod shared;

use aya_ebpf::helpers::{bpf_d_path, bpf_get_current_cgroup_id, bpf_get_current_comm, bpf_get_current_pid_tgid};
use aya_ebpf::helpers::{bpf_get_current_uid_gid, bpf_ktime_get_boot_ns, bpf_probe_read_kernel_buf};
use aya_ebpf::macros::{lsm, map};
use aya_ebpf::maps::lpm_trie::Key;
use aya_ebpf::maps::{HashMap, LpmTrie, PerCpuArray, RingBuf};
use aya_ebpf::programs::LsmContext;
use shared::{CONNECT, Event, LONGEST, Place, Rule, START, Service, WRITE};

/// Which control group belongs to which service?
#[map]
static SERVICES: HashMap<u64, Service> = HashMap::with_max_entries(1024, 0);
#[map]
static RULES: HashMap<Rule, u8> = HashMap::with_max_entries(16384, 0);
#[map]
static PLACES: LpmTrie<Place, u8> = LpmTrie::with_max_entries(4096, 1); // BPF_F_NO_PREALLOC: a trie can't do without it
#[map]
static EVENTS: RingBuf = RingBuf::with_byte_size(1024 * 1024, 0);
#[map]
static LOST: PerCpuArray<u64> = PerCpuArray::with_max_entries(1, 0);

const NO: i32 = -1; // EPERM, "operation not permitted"

// Where these fields lie depends on the kernel. The other half looks it up, and writes it here before the program is loaded.
#[unsafe(no_mangle)]
static BPRM_FILE: u64 = 0;
#[unsafe(no_mangle)]
static FILE_PATH: u64 = 0;
#[unsafe(no_mangle)]
static FILE_MODE: u64 = 0;

#[inline(always)]
unsafe fn field(object: *const u8, place: &u64) -> *const u8 {
    unsafe { object.add(core::ptr::read_volatile(place) as usize) }
}

/// The service that asks. Nearly everything on a machine belongs to none, and then we're done.
#[inline(always)]
fn service() -> Option<Service> {
    unsafe { SERVICES.get(&bpf_get_current_cgroup_id()) }.copied()
}

/// The kernel says where this is, however it was named by the one who asks. After its end, there are only zeros.
#[inline(always)]
unsafe fn say(path: *const u8, what: &mut [u8; LONGEST]) {
    let mut text = [0u8; LONGEST]; // the kernel may leave something behind the end in here
    let length = unsafe { bpf_d_path(path as *mut _, text.as_mut_ptr().cast(), LONGEST as u32) } as usize;
    // If it's too long, then `length` is a negative number, and so a very big one here. Nothing is copied, and no rule has an empty path.
    if let Some(part) = what.get_mut(..length) {
        let _ = unsafe { bpf_probe_read_kernel_buf(text.as_ptr(), part) };
    }
}

/// This service wants something that isn't in its policy. The answer doesn't depend on whether anybody hears of it.
#[inline(always)]
fn stranger(service: Service, rule: &Rule) -> i32 {
    let refused = (service.refuse != 0) as u32;
    if let Some(mut place) = EVENTS.reserve::<Event>(0) {
        place.write(Event {
            time: unsafe { bpf_ktime_get_boot_ns() },
            refused,
            pid: (bpf_get_current_pid_tgid() >> 32) as u32,
            uid: bpf_get_current_uid_gid() as u32,
            unused: 0,
            name: bpf_get_current_comm().unwrap_or_default(),
            rule: *rule,
        });
        place.submit(0);
    } else if let Some(lost) = LOST.get_ptr_mut(0) {
        unsafe { *lost += 1 }
    }
    if refused != 0 { NO } else { 0 }
}

#[inline(always)]
fn ask(service: Service, rule: &Rule) -> i32 {
    if unsafe { RULES.get(rule) }.is_some() { 0 } else { stranger(service, rule) }
}

#[lsm(hook = "bprm_check_security")]
pub fn start(ctx: LsmContext) -> i32 {
    let Some(service) = service() else { return 0 };
    let mut rule = Rule { service: service.number, kind: START, what: [0; LONGEST] };
    unsafe {
        let file = *(field(ctx.arg(0), &BPRM_FILE) as *const *const u8);
        say(field(file, &FILE_PATH), &mut rule.what);
    }
    ask(service, &rule)
}

#[lsm(hook = "file_open")]
pub fn open(ctx: LsmContext) -> i32 {
    let Some(service) = service() else { return 0 };
    let file = ctx.arg(0);
    if unsafe { *(field(file, &FILE_MODE) as *const u32) } & 2 == 0 {
        return 0; // only reads
    }
    let mut key = Key::new((4 + LONGEST as u32) * 8, Place { service: service.number, path: [0; LONGEST] });
    unsafe { say(field(file, &FILE_PATH), &mut key.data.path) };
    if PLACES.get(&key).is_some() {
        return 0;
    }
    stranger(service, &Rule { service: service.number, kind: WRITE, what: key.data.path })
}

/// Two bytes for the family, two for the port, and then the address. The rest of it isn't one, so it can't count.
#[lsm(hook = "socket_connect")]
pub fn connect(ctx: LsmContext) -> i32 {
    let Some(service) = service() else { return 0 };
    let mut rule = Rule { service: service.number, kind: CONNECT, what: [0; LONGEST] };
    let (address, length) = (ctx.arg(1), ctx.arg::<i32>(2) as u32 as usize);
    let length = if length > 28 { 28 } else { length };
    if let Some(part) = rule.what.get_mut(..length) {
        let _ = unsafe { bpf_probe_read_kernel_buf(address, part) };
    }
    match rule.what[0] {
        2 => rule.what[8..28].fill(0), // IPv4: eight bytes
        10 => rule.what[4..8].fill(0), // IPv6: the flow label
        _ => {}
    }
    ask(service, &rule)
}

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    loop {}
}

#[unsafe(link_section = "license")]
#[unsafe(no_mangle)]
static LICENSE: [u8; 13] = *b"Dual MIT/GPL\0"; // the kernel lends some of its functions only to free software
~~~

Four things are worth a second look:

- **The first line of each hook** asks whether the process belongs to a service. For nearly everything on the machine, the answer is no, and that costs one look into a map.
- **`say` asks the kernel for the path.** What the program has written down may be a link, or `/tmp/../bin/id`, or a number in `/proc`. In lesson 03 of Part 04, you've seen what comes of believing it. The kernel's own path is the true one, whatever way led there.
- **If a path is too long,** `what` stays empty, and no rule has an empty path. So it's refused. Whenever you don't know what to say in a hook, say no, and make sure that it's reported.
- **`stranger` says no, even if the report can't be written.** The refusal is the job. The report is a courtesy.

Writing uses another kind of map. A service writes many files in few directories, so the rule is the *beginning* of a path. `LpmTrie` finds the longest beginning that fits. It's made for routes in a network: `10.0.0.0/8` is the beginning of an address, too.

### Step 3. What a person writes

<!-- file: policies/shop.json -->
~~~json
{
  "version": 1,
  "services": [
    {
      "name": "shop",
      "mode": "refuse",
      "starts": ["/srv/shop", "/bin/sh", "/bin/cat", "/bin/wc"],
      "connects": ["127.0.0.1:5433"],
      "writes": ["/srv/orders/"]
    }
  ]
}
~~~

<!-- file: agent/src/policy.rs -->
~~~rust
//! What a person writes: a list of services, and what each of them may do.
use crate::shared::{CONNECT, LONGEST, Place, Rule, START};
use serde::Deserialize;
use std::net::SocketAddr;

type Result<T> = std::result::Result<T, String>;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Policy {
    pub version: u32,
    pub services: Vec<Service>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Service {
    pub name: String,
    pub mode: Mode,
    pub starts: Vec<String>,
    pub connects: Vec<SocketAddr>,
    pub writes: Vec<String>,
}

#[derive(Debug, Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Watch,
    Refuse,
}

/// A path as the kernel says it: from the root, without detours, and short enough for us.
fn path(text: &str) -> Result<[u8; LONGEST]> {
    let strange = text.split('/').skip(1).any(|part| part == "." || part == "..") || text.contains("//") || text.contains('\0');
    if !text.starts_with('/') || strange || text.len() >= LONGEST {
        return Err(format!("{text:?} isn't a path that the kernel would say"));
    }
    let mut all = [0; LONGEST];
    all[..text.len()].copy_from_slice(text.as_bytes());
    Ok(all)
}

/// An address as the kernel keeps it.
fn address(address: &SocketAddr) -> [u8; LONGEST] {
    let mut all = [0; LONGEST];
    all[2..4].copy_from_slice(&address.port().to_be_bytes());
    match address {
        SocketAddr::V4(a) => {
            all[0] = 2;
            all[4..8].copy_from_slice(&a.ip().octets());
        }
        SocketAddr::V6(a) => {
            all[0] = 10;
            all[8..24].copy_from_slice(&a.ip().octets());
        }
    }
    all
}

impl Policy {
    pub fn read(text: &[u8]) -> Result<Policy> {
        let policy: Policy = serde_json::from_slice(text).map_err(|e| e.to_string())?;
        if policy.version == 0 || policy.version > 1 << 20 || policy.services.len() > 255 {
            return Err("a strange version, or too many services".into());
        }
        for service in &policy.services {
            let good = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-';
            if service.name.is_empty() || !service.name.bytes().all(good) {
                return Err(format!("{:?} isn't a name", service.name)); // it becomes a part of a path
            }
            service.rules(0)?;
            service.places(0)?;
        }
        Ok(policy)
    }
}

impl Service {
    pub fn rules(&self, number: u32) -> Result<Vec<Rule>> {
        let starts = self.starts.iter().map(|text| Ok(Rule { service: number, kind: START, what: path(text)? }));
        let connects = self.connects.iter().map(|a| Ok(Rule { service: number, kind: CONNECT, what: address(a) }));
        starts.chain(connects).collect()
    }
    /// Each with the number of bits that have to be the same.
    pub fn places(&self, number: u32) -> Result<Vec<(u32, Place)>> {
        let place = |text: &String| Ok((32 + 8 * text.len() as u32, Place { service: number, path: path(text)? }));
        self.writes.iter().map(place).collect()
    }
}
~~~

`deny_unknown_fields` is one word for a whole class of accidents. Without it, somebody writes `"write"` instead of `"writes"`, and the policy is accepted, and means something else. The same goes for paths: `/srv/../etc/` is never what the kernel says, so this rule would never match. Better to refuse it here, while a person is looking.

### Step 4. The agent

<!-- file: agent/Cargo.toml -->
~~~toml
[package]
name = "agent"
version = "0.1.0"
edition = "2024"

[dependencies]
aya = "=0.16.0"
serde = { version = "1", features = ["derive"] }
serde_json = "1"
~~~

<!-- file: agent/src/btf.rs -->
~~~rust
//! The kernel describes its own structs in /sys/kernel/btf/vmlinux. This finds the place of a field in one of them.
use std::error::Error;

const STRUCT: usize = 4;
const UNION: usize = 5;

struct Types<'a> {
    btf: &'a [u8],
    names: usize,
    at: Vec<usize>, // where each type begins; the first one, "void", isn't written down
}

impl<'a> Types<'a> {
    fn number(&self, at: usize) -> usize {
        u32::from_le_bytes(self.btf[at..at + 4].try_into().unwrap()) as usize
    }

    fn name(&self, at: usize) -> &'a [u8] {
        self.btf[self.names + self.number(at)..].split(|&b| b == 0).next().unwrap()
    }

    fn read(btf: &'a [u8]) -> Self {
        let mut types = Types { btf, names: 0, at: vec![0] };
        let header = types.number(4);
        types.names = header + types.number(16);
        let mut at = header + types.number(8);
        let end = at + types.number(12);
        while at < end {
            types.at.push(at);
            let info = types.number(at + 4);
            let count = info & 0xffff;
            at += 12
                + match info >> 24 & 0x1f {
                    1 | 14 | 17 => 4,                       // a number, a variable, a tag
                    3 => 12,                                // an array
                    STRUCT | UNION | 15 | 19 => 12 * count, // the last two: a section, an enum with 64 bits
                    6 | 13 => 8 * count,                    // an enum, the parameters of a function
                    _ => 0,
                };
        }
        types
    }

    /// find looks in a struct, and in the parts of it that have no name of their own. It answers in bits.
    fn find(&self, at: usize, field: &[u8]) -> Option<usize> {
        let info = self.number(at + 4);
        if !matches!(info >> 24 & 0x1f, STRUCT | UNION) {
            return None;
        }
        (0..info & 0xffff).map(|n| at + 12 + 12 * n).find_map(|member| {
            let place = self.number(member + 8) & if info >> 31 == 1 { 0xff_ffff } else { usize::MAX };
            match self.name(member) {
                name if name == field => Some(place),
                b"" => self.find(self.at[self.number(member + 4)], field).map(|inside| place + inside),
                _ => None,
            }
        })
    }
}

pub fn place(btf: &[u8], wanted: &str, field: &str) -> Result<u64, Box<dyn Error>> {
    let types = Types::read(btf);
    let is_it = |at: &&usize| types.name(**at) == wanted.as_bytes() && types.number(**at + 4) >> 24 & 0x1f == STRUCT;
    let at = types.at[1..].iter().find(is_it).ok_or(format!("the kernel has no struct {wanted}"))?;
    let bits = types.find(*at, field.as_bytes()).ok_or(format!("struct {wanted} has no field {field}"))?;
    Ok(bits as u64 / 8)
}
~~~

You know that file from Part 04: it finds the place of a field in a struct of *this* kernel.

<!-- file: agent/src/kernel.rs -->
~~~rust
//! Loads the kernel's half, and changes what it allows.
use crate::btf;
use crate::policy::{Mode, Policy};
use crate::shared::{Event, Place, Rule, Service};
use aya::maps::lpm_trie::Key;
use aya::maps::{HashMap, LpmTrie, MapData, PerCpuArray, RingBuf};
use aya::programs::Lsm;
use aya::{Btf, EbpfLoader, Pod};
use std::error::Error;
use std::os::unix::fs::MetadataExt;

type Result<T> = std::result::Result<T, Box<dyn Error>>;

const HOOKS: [(&str, &str); 3] = [("start", "bprm_check_security"), ("open", "file_open"), ("connect", "socket_connect")];

// SAFETY: these are plain numbers without gaps, so every pattern of bits is allowed in them.
unsafe impl Pod for Rule {}
unsafe impl Pod for Place {}
unsafe impl Pod for Service {}

pub struct Kernel {
    services: HashMap<MapData, u64, Service>,
    rules: HashMap<MapData, Rule, u8>,
    places: LpmTrie<MapData, Place, u8>,
    lost: PerCpuArray<MapData, u64>,
    events: RingBuf<MapData>,
    _programs: aya::Ebpf,
}

impl Kernel {
    pub fn load(file: &str) -> Result<Kernel> {
        let layout = std::fs::read("/sys/kernel/btf/vmlinux")?;
        let mut kernel = EbpfLoader::new()
            .override_global("BPRM_FILE", &btf::place(&layout, "linux_binprm", "file")?, true)
            .override_global("FILE_PATH", &btf::place(&layout, "file", "f_path")?, true)
            .override_global("FILE_MODE", &btf::place(&layout, "file", "f_mode")?, true)
            .load_file(file)?;
        let types = Btf::from_sys_fs()?;
        for (name, hook) in HOOKS {
            let program: &mut Lsm = kernel.program_mut(name).ok_or(name)?.try_into()?;
            program.load(hook, &types)?;
            program.attach()?;
        }
        let mut map = |name: &str| kernel.take_map(name).ok_or(format!("no map {name}"));
        Ok(Kernel {
            services: map("SERVICES")?.try_into()?,
            rules: map("RULES")?.try_into()?,
            places: map("PLACES")?.try_into()?,
            lost: map("LOST")?.try_into()?,
            events: map("EVENTS")?.try_into()?,
            _programs: kernel,
        })
    }

    /// First everything that the new version allows, then one switch for each service, and then the old rules go.
    /// So there's no moment in which half of each is true.
    pub fn apply(&mut self, policy: &Policy) -> Result<()> {
        let mine = |number: u32| number >> 8 == policy.version;
        let mut now = vec![];
        for (n, service) in policy.services.iter().enumerate() {
            let number = policy.version << 8 | n as u32;
            for rule in service.rules(number)? {
                self.rules.insert(&rule, &1, 0)?;
            }
            for (bits, place) in service.places(number)? {
                self.places.insert(&Key::new(bits, place), &1, 0)?;
            }
            // The number of a control group is that of its directory.
            let group = std::fs::metadata(format!("/sys/fs/cgroup/guarded/{}", service.name))
                .map_err(|e| format!("service {}: {e}", service.name))?
                .ino();
            now.push((group, Service { number, refuse: (service.mode == Mode::Refuse) as u32 }));
        }
        for (group, service) in &now {
            self.services.insert(group, service, 0)?;
        }
        let gone: Vec<u64> = self.services.keys().filter_map(|g| g.ok()).filter(|g| now.iter().all(|(group, _)| group != g)).collect();
        for group in gone {
            self.services.remove(&group)?;
        }
        let old: Vec<Rule> = self.rules.keys().filter_map(|r| r.ok()).filter(|r| !mine(r.service)).collect();
        for rule in old {
            self.rules.remove(&rule)?;
        }
        let old: Vec<Key<Place>> = self.places.keys().filter_map(|k| k.ok()).filter(|k| !mine(k.data().service)).collect();
        for place in old {
            self.places.remove(&place)?;
        }
        Ok(())
    }

    pub fn next(&mut self) -> Option<Event> {
        // SAFETY: the kernel wrote these bytes from the same struct.
        self.events.next().map(|bytes| unsafe { std::ptr::read_unaligned(bytes.as_ptr().cast()) })
    }

    pub fn lost(&self) -> Result<u64> {
        Ok(self.lost.get(&0, 0)?.iter().sum())
    }
}
~~~

<!-- file: agent/src/report.rs -->
~~~rust
//! What the services wanted, in words.
use crate::shared::{CONNECT, Event, START, WRITE};
use std::net::{Ipv4Addr, Ipv6Addr};

pub fn text(bytes: &[u8]) -> String {
    let end = bytes.iter().position(|&b| b == 0).unwrap_or(bytes.len());
    bytes[..end].escape_ascii().to_string()
}

fn address(b: &[u8]) -> String {
    let port = u16::from_be_bytes([b[2], b[3]]);
    match u16::from_ne_bytes([b[0], b[1]]) {
        1 => format!("unix:{}", text(&b[2..])),
        2 => format!("{}:{port}", Ipv4Addr::new(b[4], b[5], b[6], b[7])),
        10 => format!("[{}]:{port}", Ipv6Addr::from(<[u8; 16]>::try_from(&b[8..24]).unwrap())),
        family => format!("family {family}"),
    }
}

/// For example "starts /bin/id".
pub fn wish(event: &Event) -> String {
    let what = &event.rule.what;
    match event.rule.kind {
        START => format!("starts {}", text(what)),
        CONNECT => format!("connects {}", address(what)),
        WRITE => format!("writes {}", text(what)),
        kind => format!("kind {kind}"),
    }
}
~~~

<!-- file: agent/src/main.rs -->
~~~rust
//! agent POLICY SECONDS: gives the kernel a policy, and prints what the services want and mustn't have.
mod btf;
mod kernel;
mod policy;
mod report;
#[path = "../../kernel/src/shared.rs"]
mod shared;

use kernel::Kernel;
use policy::Policy;
use report::{text, wish};
use std::error::Error;
use std::time::{Duration, Instant};

fn main() -> Result<(), Box<dyn Error>> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [file, seconds] = &args[..] else { return Err("agent POLICY SECONDS".into()) };
    let policy = Policy::read(&std::fs::read(file)?)?;
    let mut kernel = Kernel::load("/lab/kernel.o")?;
    kernel.apply(&policy)?;
    println!("version {} is in the kernel", policy.version);
    let (begin, seconds) = (Instant::now(), Duration::from_secs_f64(seconds.parse()?));
    while begin.elapsed() < seconds {
        while let Some(event) = kernel.next() {
            let service = &policy.services[(event.rule.service & 255) as usize].name;
            let verdict = if event.refused == 1 { "refused" } else { "noticed" };
            println!("{verdict}  {service}  {}  ({}, user {})", wish(&event), text(&event.name), event.uid);
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    println!("{} lost", kernel.lost()?);
    Ok(())
}
~~~

Read `apply` once more. Each version of a policy gets numbers of its own, `version << 8 | n`. The new rules go in next to the old ones, and nobody uses them yet. Then, a single write switches a service over. Only then do the old rules go. You did the same with routes in Switchyard: **build the new thing completely, then change one pointer.**

### Step 5. Somebody has to start the shop

On a real machine, systemd or a container runtime puts a service into its control group. Here, a small program does it:

<!-- file: tries/Cargo.toml -->
~~~toml
[package]
name = "tries"
version = "0.1.0"
edition = "2024"
~~~

<!-- file: tries/src/main.rs -->
~~~rust
//! tries enter SERVICE USER PROGRAM...: starts a program the way the machine starts a service: in its control group, and as its user.
use std::os::unix::process::CommandExt;
use std::process::{Command, exit};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.iter().map(String::as_str).collect::<Vec<_>>()[..] {
        ["enter", service, user, program, ref rest @ ..] => {
            std::fs::write(format!("/sys/fs/cgroup/guarded/{service}/cgroup.procs"), std::process::id().to_string()).unwrap();
            let user = user.parse().unwrap();
            let error = Command::new(program).args(rest).uid(user).gid(user).current_dir("/tmp").exec();
            println!("can't start {program}: {error}");
            exit(1);
        }
        _ => panic!("tries enter SERVICE USER PROGRAM..."),
    }
}
~~~

<!-- file: guest/town.sh -->
~~~bash
# The machine as it is each day: a shop, its orders, and its database.
town() {
    mkdir -p /srv/orders /etc/cron /sys/fs/cgroup/guarded/shop
    i=100; while [ $i -lt 140 ]; do echo "one lamp" > /srv/orders/2026-12-28-$i; i=$((i + 1)); done
    printf '127.0.0.1:5433\nnot-a-real-password\n' > /srv/settings
    cp shop /srv/ && chown -R shop /srv/orders /srv/settings && chmod 600 /srv/settings && chmod 1777 /tmp
    nc -ll -p 5433 -e /bin/true 2> /dev/null &
    nc -ll -p 4444 -e /bin/true 2> /dev/null & # somebody who shouldn't hear from the shop
}
in_shop() { tries enter shop 2000 "$@"; }
open_shop() {
    in_shop /srv/shop &
    until ask / > /dev/null 2>&1; do sleep 0.02; done
}
ask() { wget -q -O - "http://127.0.0.1:8080$1"; }
start_agent() { # and wait until its policy is in the kernel
    agent "$@" > out/agent.txt 2>&1 & watch=$!
    until grep -q 'is in the kernel' out/agent.txt; do sleep 0.02; kill -0 $watch || { cat out/agent.txt; exit 1; }; done
}
~~~

<!-- file: guest/first.sh -->
~~~bash
. ./town.sh
town
open_shop
start_agent shop.json 1
echo "a report: $(ask '/report?day=2026-12-28')"
echo "an attack: $(ask '/report?day=x;id;')"
echo "another one: $(ask '/report?day=x;echo+x>/tmp/x;nc+127.0.0.1+4444;')"
wait $watch
cat out/agent.txt
~~~

<!-- run: ./build.sh && ./vm.sh guest/first.sh bin/{kernel.o,agent,shop,tries} guest/town.sh policies/shop.json -->

~~~bash
./build.sh
./vm.sh guest/first.sh bin/{kernel.o,agent,shop,tries} guest/town.sh policies/shop.json
~~~

~~~text
$ ./build.sh
$ ./vm.sh guest/first.sh bin/{kernel.o,agent,shop,tries} guest/town.sh policies/shop.json
a report: 40
an attack: 0
another one: 0
version 1 is in the kernel
refused  shop  starts /bin/id  (sh, user 2000)
refused  shop  writes /tmp/x  (sh, user 2000)
refused  shop  starts /bin/nc  (sh, user 2000)
0 lost
~~~

The report works: 40 orders. The attack is the one from Part 04, and it doesn't. The hole is still there, and somebody walks through it. But behind it, there's nothing. `id` doesn't start, nothing is written to `/tmp`, and `nc` never gets to connect.

The `0` is what `wc` has counted after the shell had tried and failed. That's a good sign, too: the shop has refused *one* wish, and not the visitor. It goes on for everybody else.

## Break it

What if you've forgotten something? Take `/bin/wc` out:

<!-- run: sed 's#, "/bin/wc"##' policies/shop.json > out/shop.json && ./vm.sh guest/first.sh bin/{kernel.o,agent,shop,tries} guest/town.sh out/shop.json | grep -E 'a report|wc' -->

~~~bash
sed 's#, "/bin/wc"##' policies/shop.json > out/shop.json
./vm.sh guest/first.sh bin/{kernel.o,agent,shop,tries} guest/town.sh out/shop.json | grep -E 'a report|wc'
~~~

~~~text
$ sed 's#, "/bin/wc"##' policies/shop.json > out/shop.json
$ ./vm.sh guest/first.sh bin/{kernel.o,agent,shop,tries} guest/town.sh out/shop.json | grep -E 'a report|wc'
a report:
refused  shop  starts /bin/wc  (sh, user 2000)
refused  shop  starts /bin/wc  (sh, user 2000)
refused  shop  starts /bin/wc  (sh, user 2000)
~~~

No report for anybody. The agent has done to the shop what an attacker would like to do. This is the other half of the job, and most tools of this kind don't fail because of attackers. They fail because on the second day, somebody switches them off. In the policy, there's a word against that: with `"mode": "watch"`, it says `noticed` instead of `refused`. Try it. You'll need it in lesson 05.

## Check it

1. The shop makes a copy of `/bin/id`, and calls it `/srv/orders/sh`. Does that start?
2. Why are the rules looked up by the service's *number*, and not by its control group?
3. Two processes of the shop ask at the same moment, on two processors, while `apply` is running. Can one be judged by the old version, and the other by the new one?
4. The agent sleeps for 5 ms between two looks into the buffer. Does an attacker have 5 ms, then?

<details><summary>Answers</summary>

1. No. It may write there, but `/srv/orders/sh` isn't in `starts`. The name after the last `/` means nothing.
2. Then one write switches all rules of a service at once. With the control group in each rule, there'd be a moment with half of the old ones and half of the new ones.
3. Yes, and that's fine: each question gets an answer from one complete version. What may never happen is an answer from a mixture.
4. No. The kernel has decided on its own, before the program started. The 5 ms are how much later *you* hear of it.

</details>

**Explain it:** To a colleague from the shop who asks: "And what if your thing has a bug? Then you stop the whole machine!" Two of your answers should be about the verifier and about `watch`. What's the honest third one?

Commit your work.

**Read.** `man 7 cgroups`, the part "Cgroups version 2", until you know who may move a process from one group to another. Lesson 04 depends on it.
