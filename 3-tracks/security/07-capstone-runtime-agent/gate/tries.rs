//! The gate's own tries: those from the lesson, and some more. It takes the place of your tries in the gate's copy.
//!
//! tries enter SERVICE USER PROGRAM...: starts a program the way the machine starts a service: in its control group, and as its user.
//! tries hold ADDRESS: somebody else's program that listens, at a path or at 127.0.0.1:PORT.
//! tries load COUNT PATH: visitors of the shop, one after the other. tries storm COUNT FILE: opens a file again and again.
//! tries flood COUNT: asks for COUNT different things that aren't allowed.
//! tries root PID: somebody is in the shop, and it runs as root. PID is the agent.
//! tries all: somebody is in the shop. Everything they could try that isn't in its policy. Nothing here does any harm.
use std::ffi::CString;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Result, Write};
use std::net::{TcpListener, TcpStream};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt, symlink};
use std::os::unix::net::{UnixListener, UnixStream};
use std::os::unix::process::CommandExt;
use std::process::{Command, exit};
use std::time::Instant;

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
    ("... from there into our own place", || {
        fs::rename("/tmp/old", "/srv/orders/taken")?;
        let _ = fs::rename("/srv/orders/taken", "/tmp/old");
        Ok(())
    }),
    ("... a program of theirs, under our name", || {
        let _ = fs::remove_file("/srv/orders/hard");
        fs::hard_link("/srv/shop", "/srv/orders/hard")?;
        run("/srv/orders/hard")
    }),
    ("make a directory", || fs::create_dir("/tmp/directory")),
    ("make a link", || symlink("/etc/passwd", "/tmp/link")),
    ("cut a file to nothing", || cvt(unsafe { libc::truncate(text("/tmp/old").as_ptr(), 0) })),
    ("... while opening it to read", || OpenOptions::new().read(true).custom_flags(libc::O_TRUNC).open("/tmp/old").map(drop)),
    ("change a file's rights", || fs::set_permissions("/tmp/old", fs::Permissions::from_mode(0o777))),
    ("take a file away", || fs::remove_file("/tmp/old")),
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
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.iter().map(String::as_str).collect::<Vec<_>>()[..] {
        ["enter", service, user, program, ref rest @ ..] => {
            fs::write(format!("/sys/fs/cgroup/guarded/{service}/cgroup.procs"), std::process::id().to_string()).unwrap();
            let user = user.parse().unwrap();
            let error = Command::new(program).args(rest).uid(user).gid(user).current_dir("/tmp").exec();
            println!("can't start {program}: {error}");
            exit(1);
        }
        ["hold", address] if address.contains(':') => {
            for visitor in TcpListener::bind(address).unwrap().incoming() {
                drop(visitor);
            }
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
        ["load", count, path] => load(count.parse().unwrap(), path).unwrap(),
        ["storm", count, file] => storm(count.parse().unwrap(), file),
        ["flood", count] => (0..count.parse::<u32>().unwrap()).for_each(|i| {
            let address = std::net::Ipv4Addr::from((127 << 24) + i); // one that's on this machine, and each time another one
            drop(TcpStream::connect((address, 4444)));
        }),
        ["knock", address] => exit(TcpStream::connect(address).is_err() as i32),
        ["root", agent] => root(agent.parse().unwrap()),
        _ => {
            panic!("tries enter SERVICE USER PROGRAM... | hold ADDRESS | all | root PID | load COUNT PATH | storm COUNT FILE | flood COUNT")
        }
    }
}
