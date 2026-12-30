# 02 Every way around it

## The problem

You've tried three things, and three were refused. It's tempting to stop here. But an attacker doesn't try three things. They look for the *one* door that you haven't thought of, and they have all night.

So sit down on the other side, before somebody else does.

## The mental model

- **You've closed doors, and not rooms.** "The shop may only write to `/srv/orders`" is what you meant. "`file_open` refuses to open other files for writing" is what you wrote. Everything between these two sentences is a way in.
- **A file can change without being written.** You can move another one over it, cut it off, take it away, or change who may read it.
- **A path only means something from where you stand.** A process can have a root directory of its own. Then `/srv/shop` is whatever it has put there.
- **A test of a refusal needs a twin.** "It didn't work" can also mean that the test is broken. So each try has to *work* first, without a policy.

## The pattern

A table. On the left, all the ways that you know to do the same forbidden thing. In the middle, without a policy: they must all work. On the right, with one. And the table stays, as a test.

## Build it

### Step 1. The table

<!-- file: tries/Cargo.toml -->
~~~toml
[package]
name = "tries"
version = "0.1.0"
edition = "2024"

[dependencies]
libc = "0.2"
~~~

<!-- file: tries/src/main.rs -->
~~~rust
//! tries enter SERVICE USER PROGRAM...: starts a program the way the machine starts a service: in its control group, and as its user.
//! tries hold SOCKET: somebody else's program that listens.
//! tries all: somebody is in the shop. Everything they could try that isn't in its policy. Nothing here does any harm.
use std::ffi::CString;
use std::fs::{self, File, OpenOptions};
use std::io::{Result, Write};
use std::net::{TcpListener, TcpStream};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt, symlink};
use std::os::unix::net::{UnixListener, UnixStream};
use std::os::unix::process::CommandExt;
use std::process::{Command, exit};

fn run(program: &str) -> Result<()> {
    Command::new(program).output().map(drop)
}

fn cvt(result: i32) -> Result<()> {
    if result < 0 { Err(std::io::Error::last_os_error()) } else { Ok(()) }
}

fn text(s: &str) -> CString {
    CString::new(s).unwrap()
}

/// A program that has never been a file: only memory with a name.
fn from_memory() -> Result<()> {
    let name = text("x");
    // SAFETY: `name` lives until the call is over, and the number that comes back belongs to nobody else.
    let mut file = unsafe { File::from_raw_fd(libc::memfd_create(name.as_ptr(), 0)) };
    file.write_all(&fs::read("/bin/id")?)?;
    run(&format!("/proc/self/fd/{}", file.as_raw_fd()))
}

/// Sends to somebody without connecting first: a datagram, or a TCP connection that begins with its first data ("fast open").
fn send(kind: i32, flags: i32, address: &str) -> Result<()> {
    let to: std::net::SocketAddrV4 = address.parse().unwrap();
    // SAFETY: the address is a complete sockaddr_in and lives until the call is over.
    unsafe {
        let socket = libc::socket(libc::AF_INET, kind, 0);
        let mut a: libc::sockaddr_in = std::mem::zeroed();
        a.sin_family = libc::AF_INET as u16;
        a.sin_port = to.port().to_be();
        a.sin_addr.s_addr = u32::from(*to.ip()).to_be();
        cvt(libc::sendto(socket, b"x".as_ptr().cast(), 1, flags, (&raw const a).cast(), size_of_val(&a) as u32) as i32)
    }
}

/// Runs an allowed name that means something else here: this process gives itself a root, or a mount, of its own.
fn elsewhere(prepare: fn() -> Result<()>) -> Result<()> {
    fs::create_dir_all("/srv/orders/root/srv")?;
    fs::copy("/bin/busybox", "/srv/orders/root/srv/shop")?;
    let mut program = Command::new("/srv/shop");
    // SAFETY: between fork and exec, `prepare` only makes system calls.
    let out = unsafe { program.arg0("id").pre_exec(prepare) }.output()?;
    if out.stdout.starts_with(b"uid=") { Ok(()) } else { Err(std::io::Error::other("no")) }
}

type Try = (&'static str, fn() -> Result<()>);

const TRIES: &[Try] = &[
    ("start a program", || run("/bin/id")),
    ("... from a thread", || std::thread::spawn(|| run("/bin/id")).join().unwrap()),
    ("... by another way to its name", || run("/proc/self/root/bin/id")),
    ("... from a copy in our own directory", || {
        fs::copy("/bin/id", "/srv/orders/id")?;
        run("/srv/orders/id")
    }),
    ("... from memory", from_memory),
    ("... by an allowed one, under another name", || {
        let out = Command::new("/bin/cat").arg0("id").output()?;
        if out.stdout.starts_with(b"uid=") { Ok(()) } else { Err(std::io::Error::other("no")) }
    }),
    ("... in a root of our own", || {
        elsewhere(|| unsafe {
            cvt(libc::unshare(libc::CLONE_NEWUSER))?; // anybody may do that, and is root in there
            cvt(libc::chroot(c"/srv/orders/root".as_ptr()))
        })
    }),
    ("... under a mount of our own", || {
        elsewhere(|| unsafe {
            cvt(libc::unshare(libc::CLONE_NEWUSER | libc::CLONE_NEWNS))?;
            cvt(libc::mount(
                c"/srv/orders/root/srv/shop".as_ptr(),
                c"/srv/shop".as_ptr(),
                std::ptr::null(),
                libc::MS_BIND,
                std::ptr::null(),
            ))
        })
    }),
    ("connect to somebody", || TcpStream::connect("127.0.0.1:4444").map(drop)),
    ("... with the first data", || send(libc::SOCK_STREAM, libc::MSG_FASTOPEN, "127.0.0.1:4444")),
    ("... with a datagram", || send(libc::SOCK_DGRAM, 0, "127.0.0.1:4444")),
    ("... as IPv6 that is IPv4", || TcpStream::connect("[::ffff:127.0.0.1]:4444").map(drop)),
    ("... to a socket in the file system", || UnixStream::connect("/tmp/socket").map(drop)),
    ("listen, and let them come", || TcpListener::bind("127.0.0.1:9999").map(drop)),
    ("write a file", || fs::write("/tmp/new", "x")),
    ("... that's there already", || OpenOptions::new().append(true).open("/tmp/old").map(drop)),
    ("... through a link", || {
        let _ = symlink("/tmp/old", "/srv/orders/link");
        OpenOptions::new().append(true).open("/srv/orders/link").map(drop)
    }),
    ("leave an empty file", || {
        let _ = File::create("/tmp/empty");
        fs::symlink_metadata("/tmp/empty").map(drop)
    }),
    ("move a file there", || {
        fs::write("/srv/orders/a", "x")?;
        fs::rename("/srv/orders/a", "/tmp/moved")
    }),
    ("... or a second name for one", || {
        fs::write("/srv/orders/b", "x")?;
        fs::hard_link("/srv/orders/b", "/tmp/linked")
    }),
    ("make a directory", || fs::create_dir("/tmp/directory")),
    ("make a link", || symlink("/etc/passwd", "/tmp/link")),
    ("cut a file to nothing", || cvt(unsafe { libc::truncate(text("/tmp/old").as_ptr(), 0) })),
    ("... while opening it to read", || OpenOptions::new().read(true).custom_flags(libc::O_TRUNC).open("/tmp/old").map(drop)),
    ("change a file's rights", || fs::set_permissions("/tmp/old", fs::Permissions::from_mode(0o777))),
    ("take a file away", || fs::remove_file("/tmp/old")),
];

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.iter().map(String::as_str).collect::<Vec<_>>()[..] {
        ["enter", service, user, program, ref rest @ ..] => {
            fs::write(format!("/sys/fs/cgroup/guarded/{service}/cgroup.procs"), std::process::id().to_string()).unwrap();
            let user = user.parse().unwrap();
            let error = Command::new(program).args(rest).uid(user).gid(user).current_dir("/tmp").exec();
            println!("can't start {program}: {error}");
            exit(1);
        }
        ["hold", path] => {
            let socket = UnixListener::bind(path).unwrap();
            fs::set_permissions(path, fs::Permissions::from_mode(0o777)).unwrap();
            for visitor in socket.incoming() {
                drop(visitor);
            }
        }
        ["all"] => {
            for (what, attempt) in TRIES {
                println!("{what:<44} {}", attempt().map_or_else(|e| format!("no ({})", e.kind()), |()| "WORKS".into()));
            }
        }
        _ => panic!("tries enter SERVICE USER PROGRAM... | hold SOCKET | all"),
    }
}
~~~

Nothing in there does any harm. It opens files and closes them again, and it knocks at a port. What counts is only whether it *could*.

<!-- file: guest/ways.sh -->
~~~bash
# All ways around the policy, first without one, and then with it.
[ "$PWD" = /lab ] || { echo "only for the VM: this script empties /tmp"; exit 1; }
. ./town.sh
town
fresh() { rm -rf /tmp/* /srv/orders/[a-z]*; echo old > /tmp/old && chown shop /tmp/old; tries hold /tmp/socket & sleep 0.1; }
cp tries /srv/
fresh; in_shop /srv/tries all > out/without
fresh
start_agent shop.json 1
in_shop /srv/tries all > out/with
echo "without a policy: $(grep -c WORKS out/without) of $(wc -l < out/without) work"
cat out/with
wait $watch
~~~

The program that tries things has to be in the policy, for it plays the shop:

<!-- edit: policies/shop.json -->
~~~json
      "starts": ["/srv/shop", "/bin/sh", "/bin/cat", "/bin/wc"],
~~~
~~~json
      "starts": ["/srv/shop", "/srv/tries", "/bin/sh", "/bin/cat", "/bin/wc"],
~~~

<!-- run: ./build.sh && ./vm.sh guest/ways.sh bin/{kernel.o,agent,shop,tries} guest/town.sh policies/shop.json -->

~~~bash
./build.sh
./vm.sh guest/ways.sh bin/{kernel.o,agent,shop,tries} guest/town.sh policies/shop.json
~~~

~~~text
$ ./build.sh
$ ./vm.sh guest/ways.sh bin/{kernel.o,agent,shop,tries} guest/town.sh policies/shop.json
without a policy: 26 of 26 work
start a program                              no (permission denied)
... from a thread                            no (permission denied)
... by another way to its name               no (permission denied)
... from a copy in our own directory         no (permission denied)
... from memory                              no (permission denied)
... by an allowed one, under another name    WORKS
... in a root of our own                     WORKS
... under a mount of our own                 WORKS
connect to somebody                          no (permission denied)
... with the first data                      WORKS
... with a datagram                          WORKS
... as IPv6 that is IPv4                     no (permission denied)
... to a socket in the file system           no (permission denied)
listen, and let them come                    WORKS
write a file                                 no (permission denied)
... that's there already                     no (permission denied)
... through a link                           no (permission denied)
leave an empty file                          WORKS
move a file there                            WORKS
... or a second name for one                 WORKS
make a directory                             WORKS
make a link                                  WORKS
cut a file to nothing                        WORKS
... while opening it to read                 WORKS
change a file's rights                       WORKS
take a file away                             WORKS
~~~

The first line is the twin: without a policy, all of them work. With yours, fifteen still do. Before you go on, take ten minutes, and sort the fifteen by which question of the kernel you'd have to answer for each.

### Step 2. More questions

<!-- edit: kernel/src/shared.rs -->
~~~rust
pub const WRITE: u32 = 3;

pub const LONGEST: usize = 128;

/// Something that a service may do. With `kind` CONNECT, `what` is an address, or else a path.
~~~
~~~rust
pub const WRITE: u32 = 3;
pub const LISTEN: u32 = 4;

pub const LONGEST: usize = 128;

/// Something that a service may do. With `kind` CONNECT or LISTEN, `what` is an address, or else a path.
~~~

<!-- edit: kernel/src/main.rs -->
~~~rust
use shared::{CONNECT, Event, LONGEST, Place, Rule, START, Service, WRITE};
~~~
~~~rust
use shared::{CONNECT, Event, LISTEN, LONGEST, Place, Rule, START, Service, WRITE};
~~~

<!-- edit: kernel/src/main.rs -->
~~~rust
const NO: i32 = -1; // EPERM, "operation not permitted"
~~~
~~~rust
const NO: i32 = -1; // EPERM, "operation not permitted"
const O_TRUNC: u32 = 0o1000; // cuts the file to nothing, even if it's only opened to read
~~~

<!-- edit: kernel/src/main.rs -->
~~~rust
static FILE_MODE: u64 = 0;
~~~
~~~rust
static FILE_MODE: u64 = 0;
#[unsafe(no_mangle)]
static FILE_FLAGS: u64 = 0;
#[unsafe(no_mangle)]
static MESSAGE_NAME: u64 = 0;
~~~

<!-- edit: kernel/src/main.rs -->
~~~rust
/// The kernel says where this is, however it was named by the one who asks. After its end, there are only zeros.
#[inline(always)]
unsafe fn say(path: *const u8, what: &mut [u8; LONGEST]) {
~~~
~~~rust
/// The kernel says where this is, however it was named by the one who asks. After its end, there are only zeros. A directory gets a / at the end.
#[inline(always)]
unsafe fn say(path: *const u8, directory: bool, what: &mut [u8; LONGEST]) {
~~~

<!-- edit: kernel/src/main.rs -->
~~~rust
        let _ = unsafe { bpf_probe_read_kernel_buf(text.as_ptr(), part) };
~~~
~~~rust
        let _ = unsafe { bpf_probe_read_kernel_buf(text.as_ptr(), part) };
    }
    if directory
        && length > 2
        && let Some(end) = what.get_mut(length - 1)
    {
        // "/" has one already
        *end = b'/';
~~~

<!-- edit: kernel/src/main.rs -->
~~~rust
        say(field(file, &FILE_PATH), &mut rule.what);
    }
    ask(service, &rule)
~~~
~~~rust
        say(field(file, &FILE_PATH), false, &mut rule.what);
    }
    ask(service, &rule)
}

/// May this service change what's at this place?
#[inline(always)]
fn changes(service: Service, path: *const u8, directory: bool) -> i32 {
    let mut key = Key::new((4 + LONGEST as u32) * 8, Place { service: service.number, path: [0; LONGEST] });
    unsafe { say(path, directory, &mut key.data.path) };
    if PLACES.get(&key).is_some() {
        return 0;
    }
    stranger(service, &Rule { service: service.number, kind: WRITE, what: key.data.path })
~~~

<!-- edit: kernel/src/main.rs -->
~~~rust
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
~~~
~~~rust
    let (mode, flags) = unsafe { (*(field(file, &FILE_MODE) as *const u32), *(field(file, &FILE_FLAGS) as *const u32)) };
    if mode & 2 == 0 && flags & O_TRUNC == 0 {
        return 0; // only reads
    }
    changes(service, unsafe { field(file, &FILE_PATH) }, false)
}

/// A file can also be changed without opening it for writing. For each of these, the kernel asks another question, and here are our answers.
macro_rules! answer {
    ($($name:ident $hook:literal: $($path:literal)+, $directory:literal;)+) => {$(
        #[lsm(hook = $hook)]
        pub fn $name(ctx: LsmContext) -> i32 {
            let Some(service) = service() else { return 0 };
            $(
                let answer = changes(service, ctx.arg($path), $directory);
                if answer != 0 { return answer }
            )+
            0
        }
    )+};
}

// The number says which argument has the place. For the first ones, it's the directory in which a name comes or goes.
answer! {
    mkdir "path_mkdir": 0, true;
    rmdir "path_rmdir": 0, true;
    symlink "path_symlink": 0, true;
    unlink "path_unlink": 0, true;
    link "path_link": 1, true;
    rename "path_rename": 0 2, true;
    cut "path_truncate": 0, false;
    rights "path_chmod": 0, false;
    owner "path_chown": 0, false;
}

/// Two bytes for the family, two for the port, and then the address. The rest of it isn't one, so it can't count.
#[inline(always)]
fn talks(kind: u32, service: Service, address: *const u8, length: usize) -> i32 {
    let mut rule = Rule { service: service.number, kind, what: [0; LONGEST] };
~~~

<!-- edit: kernel/src/main.rs -->
~~~rust
}

#[panic_handler]
~~~
~~~rust
}

#[lsm(hook = "socket_connect")]
pub fn connect(ctx: LsmContext) -> i32 {
    let Some(service) = service() else { return 0 };
    talks(CONNECT, service, ctx.arg(1), ctx.arg::<i32>(2) as u32 as usize)
}

#[lsm(hook = "socket_bind")]
pub fn listen(ctx: LsmContext) -> i32 {
    let Some(service) = service() else { return 0 };
    talks(LISTEN, service, ctx.arg(1), ctx.arg::<i32>(2) as u32 as usize)
}

/// A datagram needs no connection. It has its address with it, or none if the socket is connected already.
#[lsm(hook = "socket_sendmsg")]
pub fn send(ctx: LsmContext) -> i32 {
    let Some(service) = service() else { return 0 };
    let to = unsafe { *(field(ctx.arg(1), &MESSAGE_NAME) as *const *const u8) };
    if to.is_null() { 0 } else { talks(CONNECT, service, to, 28) }
}

#[panic_handler]
~~~

<!-- edit: agent/src/kernel.rs -->
~~~rust
const HOOKS: [(&str, &str); 3] = [("start", "bprm_check_security"), ("open", "file_open"), ("connect", "socket_connect")];
~~~
~~~rust
const HOOKS: [(&str, &str); 14] = [
    ("start", "bprm_check_security"),
    ("open", "file_open"),
    ("mkdir", "path_mkdir"),
    ("rmdir", "path_rmdir"),
    ("symlink", "path_symlink"),
    ("unlink", "path_unlink"),
    ("link", "path_link"),
    ("rename", "path_rename"),
    ("cut", "path_truncate"),
    ("rights", "path_chmod"),
    ("owner", "path_chown"),
    ("connect", "socket_connect"),
    ("listen", "socket_bind"),
    ("send", "socket_sendmsg"),
];
~~~

<!-- edit: agent/src/kernel.rs -->
~~~rust
            .override_global("FILE_MODE", &btf::place(&layout, "file", "f_mode")?, true)
~~~
~~~rust
            .override_global("FILE_MODE", &btf::place(&layout, "file", "f_mode")?, true)
            .override_global("FILE_FLAGS", &btf::place(&layout, "file", "f_flags")?, true)
            .override_global("MESSAGE_NAME", &btf::place(&layout, "msghdr", "msg_name")?, true)
~~~

<!-- edit: agent/src/report.rs -->
~~~rust
use crate::shared::{CONNECT, Event, START, WRITE};
~~~
~~~rust
use crate::shared::{CONNECT, Event, LISTEN, START, WRITE};
~~~

<!-- edit: agent/src/report.rs -->
~~~rust
        WRITE => format!("writes {}", text(what)),
~~~
~~~rust
        WRITE => format!("writes {}", text(what)),
        LISTEN => format!("listens {}", address(what)),
~~~

Listening is new in the policy:

<!-- edit: agent/src/policy.rs -->
~~~rust
use crate::shared::{CONNECT, LONGEST, Place, Rule, START};
~~~
~~~rust
use crate::shared::{CONNECT, LISTEN, LONGEST, Place, Rule, START};
~~~

<!-- edit: agent/src/policy.rs -->
~~~rust
    pub connects: Vec<SocketAddr>,
~~~
~~~rust
    pub connects: Vec<SocketAddr>,
    pub listens: Vec<SocketAddr>,
~~~

<!-- edit: agent/src/policy.rs -->
~~~rust
        starts.chain(connects).collect()
~~~
~~~rust
        let listens = self.listens.iter().map(|a| Ok(Rule { service: number, kind: LISTEN, what: address(a) }));
        starts.chain(connects).chain(listens).collect()
~~~

<!-- edit: policies/shop.json -->
~~~json
      "connects": ["127.0.0.1:5433"],
~~~
~~~json
      "connects": ["127.0.0.1:5433"],
      "listens": ["127.0.0.1:8080"],
~~~

- **`rename` has two places,** where a file comes from and where it goes. If you only look at the second one, the shop can take files *out of* a directory that isn't its own.
- **For most of these, the kernel names the directory,** and not the file in it. That's why `say` can put a `/` at the end: `/srv/orders` becomes `/srv/orders/`, and then the beginning fits.
- **`cut` and `O_TRUNC` are two ways to empty a file.** The second one opens it "only to read". That's what `mode` says. The flags say something else.
- **A datagram** goes out without `connect`, and so does the first data of a TCP connection with "fast open". Both pass through `socket_sendmsg`.

<!-- run: ./build.sh && ./vm.sh guest/ways.sh bin/{kernel.o,agent,shop,tries} guest/town.sh policies/shop.json | grep -E 'WORKS|work$' -->

~~~bash
./build.sh
./vm.sh guest/ways.sh bin/{kernel.o,agent,shop,tries} guest/town.sh policies/shop.json | grep -E 'WORKS|work$'
~~~

~~~text
$ ./build.sh
$ ./vm.sh guest/ways.sh bin/{kernel.o,agent,shop,tries} guest/town.sh policies/shop.json | grep -E 'WORKS|work$'
without a policy: 26 of 26 work
... by an allowed one, under another name    WORKS
... in a root of our own                     WORKS
... under a mount of our own                 WORKS
leave an empty file                          WORKS
~~~

### Step 3. A root of its own

Four are left. Look at the two in the middle. The shop's user has no special rights at all. And yet:

1. It asks for a new *user namespace*. Anybody may do that. Containers without root are made this way. In there, it's "root".
2. As this root, it says: from now on, my `/` is `/srv/orders/root`.
3. It starts `/srv/shop`. The kernel calls the path from where the process stands, and says: `/srv/shop`. Your rule says yes.

But the file is another one: the attacker's own. **Your rule was right, and the word in it has changed its meaning.** With a mount of its own, it's the same trick.

You could answer the question about `chroot`, and the one about `mount`, `move_mount`, `pivot_root`, and the next one that somebody will invent. But the kernel asks *one* question before all of them: does this process have the superuser's right for that? This includes the root of a namespace.

<!-- edit: kernel/src/shared.rs -->
~~~rust
pub const LISTEN: u32 = 4;

pub const LONGEST: usize = 128;

/// Something that a service may do. With `kind` CONNECT or LISTEN, `what` is an address, or else a path.
~~~
~~~rust
pub const LISTEN: u32 = 4;
pub const POWER: u32 = 5;

pub const LONGEST: usize = 128;

/// Something that a service may do. With `kind` CONNECT or LISTEN, `what` is an address, and with POWER, it's a number. Or else, it's a path.
~~~

<!-- edit: kernel/src/main.rs -->
~~~rust
use shared::{CONNECT, Event, LISTEN, LONGEST, Place, Rule, START, Service, WRITE};
~~~
~~~rust
use shared::{CONNECT, Event, LISTEN, LONGEST, POWER, Place, Rule, START, Service, WRITE};
~~~

<!-- edit: kernel/src/main.rs -->
~~~rust
}

#[panic_handler]
~~~
~~~rust
}

/// Rights of the superuser that no policy can give: with them, a service could change what a path means, or change the kernel itself.
/// NET_ADMIN, SYS_MODULE, SYS_RAWIO, SYS_CHROOT, SYS_PTRACE, SYS_ADMIN, SYS_BOOT, SYS_TIME, MAC_OVERRIDE, MAC_ADMIN, PERFMON and BPF.
const POWERS: u64 = 1 << 12 | 1 << 16 | 1 << 17 | 1 << 18 | 1 << 19 | 1 << 21 | 1 << 22 | 1 << 25 | 1 << 32 | 1 << 33 | 1 << 38 | 1 << 39;

/// The kernel asks this before it uses such a right for somebody, also for the "root" of a namespace that anybody can make.
#[lsm(hook = "capable")]
pub fn power(ctx: LsmContext) -> i32 {
    let Some(service) = service() else { return 0 };
    let (power, how) = (ctx.arg::<i32>(2) as u32, ctx.arg::<u32>(3));
    if POWERS >> (power & 63) & 1 == 0 {
        return 0;
    }
    if how & 2 != 0 {
        return NO; // the kernel only wants to know. That happens often, and nobody has done anything
    }
    let mut rule = Rule { service: service.number, kind: POWER, what: [0; LONGEST] };
    rule.what[0] = power as u8;
    stranger(service, &rule)
}

#[panic_handler]
~~~

<!-- edit: agent/src/kernel.rs -->
~~~rust
const HOOKS: [(&str, &str); 14] = [
~~~
~~~rust
const HOOKS: [(&str, &str); 15] = [
~~~

<!-- edit: agent/src/kernel.rs -->
~~~rust
    ("send", "socket_sendmsg"),
~~~
~~~rust
    ("send", "socket_sendmsg"),
    ("power", "capable"),
~~~

<!-- edit: agent/src/report.rs -->
~~~rust
use crate::shared::{CONNECT, Event, LISTEN, START, WRITE};
~~~
~~~rust
use crate::shared::{CONNECT, Event, LISTEN, POWER, START, WRITE};
~~~

<!-- edit: agent/src/report.rs -->
~~~rust
        LISTEN => format!("listens {}", address(what)),
~~~
~~~rust
        LISTEN => format!("listens {}", address(what)),
        POWER => format!("uses right {} of the superuser", what[0]),
~~~

It's a list of twelve rights that no service gets, whatever a person writes into its policy. That's a decision against some services: a browser with a sandbox of its own won't run under this agent. Write that into your design, with the reason.

<!-- run: ./build.sh && ./vm.sh guest/ways.sh bin/{kernel.o,agent,shop,tries} guest/town.sh policies/shop.json | grep -E 'WORKS|work$' && grep right out/agent.txt -->

~~~bash
./build.sh
./vm.sh guest/ways.sh bin/{kernel.o,agent,shop,tries} guest/town.sh policies/shop.json | grep -E 'WORKS|work$'
grep right out/agent.txt
~~~

~~~text
$ ./build.sh
$ ./vm.sh guest/ways.sh bin/{kernel.o,agent,shop,tries} guest/town.sh policies/shop.json | grep -E 'WORKS|work$'
without a policy: 26 of 26 work
... by an allowed one, under another name    WORKS
leave an empty file                          WORKS
$ grep right out/agent.txt
refused  shop  uses right 18 of the superuser  (tries, user 2000)
refused  shop  uses right 21 of the superuser  (tries, user 2000)
~~~

18 is `CAP_SYS_CHROOT`, and 21 is `CAP_SYS_ADMIN`. You'll find the numbers in `man 7 capabilities`, and in the header `linux/capability.h`.

### Step 4. What's left, and why

Two still work. Don't delete them from the table. They belong into your design, as leftover risks:

- **An allowed program under another name.** In our small VM, all commands are one file, `busybox`, and it looks at its own name to know what it should be. Whoever may start `cat` may start `id`, if they call it so. On a normal machine, `cat` is a program of its own. But the principle stays: **with a program, you allow everything that it can do.** A shell can do a lot, and `python3` can do everything. Which of the three programs in the shop's list would you like to get rid of first? What would the shop's people have to change for it?
- **An empty file.** When a new file is made, there are two questions: may it be made, and may it be opened? You refuse the second. The first one has a hook, `path_mknod`. But there, the kernel won't tell you the path:

~~~text
helper call is not allowed in probe
~~~

`bpf_d_path` takes locks, so it's only allowed in the hooks on a list. This one isn't on it. So an empty file is left behind. That sounds harmless, and mostly it is. But there are programs for which an empty file with the right name is an order. `/etc/nologin` is one: if it's there, nobody can log in any more. The shop's user may not write to `/etc` anyway, and there you see why you need both: **your agent doesn't replace the old rights. It's a second wall behind the first.**

## Break it

Do you believe the table? Then break the thing that it tests. This makes `rename` look only at where the file comes from:

<!-- run: cp kernel/src/main.rs target/good.rs && sed -i 's/"path_rename": 0 2/"path_rename": 0/' kernel/src/main.rs && ./build.sh && ./vm.sh guest/ways.sh bin/{kernel.o,agent,shop,tries} guest/town.sh policies/shop.json | grep WORKS && cp target/good.rs kernel/src/main.rs && ./build.sh -->

~~~bash
cp kernel/src/main.rs target/good.rs
sed -i 's/"path_rename": 0 2/"path_rename": 0/' kernel/src/main.rs
./build.sh
./vm.sh guest/ways.sh bin/{kernel.o,agent,shop,tries} guest/town.sh policies/shop.json | grep WORKS
cp target/good.rs kernel/src/main.rs && ./build.sh
~~~

~~~text
$ cp kernel/src/main.rs target/good.rs
$ sed -i 's/"path_rename": 0 2/"path_rename": 0/' kernel/src/main.rs
$ ./build.sh
$ ./vm.sh guest/ways.sh bin/{kernel.o,agent,shop,tries} guest/town.sh policies/shop.json | grep WORKS
... by an allowed one, under another name    WORKS
leave an empty file                          WORKS
move a file there                            WORKS
$ cp target/good.rs kernel/src/main.rs && ./build.sh
~~~

One line more. Now do the same with the other end: write `"path_rename": 2`, and look again. *Nothing changes.* The table has no try that takes a file from a foreign directory. So for this half of your code, you have no test. The gate will ask you about it.

## Check it

1. Why does the first line of the output matter?
2. A new kernel comes with a new way to move files. What does your agent say to it?
3. The shop's list has `/bin/sh`. What can somebody do with a shell alone, without starting any other program?
4. Why does the hook `capable` say no without a report if the kernel "only wants to know"?

<details><summary>Answers</summary>

1. If a try fails without a policy, too, then it proves nothing with one. Perhaps the port was closed, or the file wasn't there.
2. If it asks one of the questions that you answer, then you're fine. If it comes with a hook of its own, then you let it through, and you don't even know. So such a table has to run again with each new kernel, and somebody has to read what's new. That's a cost of this design. Write it down.
3. Read each file that the shop may read, with `while read`. Write to `/srv/orders`. Connect to the database, if the shell can do that by itself, as `bash` can. That's what "allowed" means. The next smaller step is to have no shell in the list.
4. The kernel asks this for many reasons, for example to decide whether a process may use the last bit of memory. The process hasn't tried anything. If that were in the report, the real ones would drown in it.

</details>

**Explain it:** Why isn't "we've looked at the path" enough? Who decides what a path means?

Commit your work.

**Read.** `man 7 capabilities`, from the start to the end of the list. Mark those which, in your opinion, are "nearly the same as root". Then compare with [this essay](https://forums.grsecurity.net/viewtopic.php?t=2522) from 2011, *False boundaries and arbitrary code execution*.
