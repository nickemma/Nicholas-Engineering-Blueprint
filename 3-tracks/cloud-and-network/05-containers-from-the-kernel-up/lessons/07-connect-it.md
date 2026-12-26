# 07 Connect it

> Cloud and network track: Containers from the kernel up · Time: ~9 h · Builds on: 06, [Cloud 01 lesson 01](../../01-networking-in-depth/lessons/01-calibrate-a-network-you-can-break.md)

## The problem

Your Redis says "Ready to accept connections", and nobody can make one. Its network namespace is an island. There's one network card, `lo`, and even that is switched off.

In [Cloud 01](../../01-networking-in-depth/lessons/01-calibrate-a-network-you-can-break.md) you joined such islands with cables, as root, and none of them could reach the world. Here you want the world, and you aren't root. You may do what you like *inside* your own namespaces, but the machine's real network isn't yours, and you can't plug a cable into it.

## The mental model

There are two ways off the island. Docker uses the first when it runs as root, and the second when it doesn't.

~~~text
 with a cable                            with a messenger

 ┌─container─┐  ┌─container─┐            ┌─container─┐
 │   eth0    │  │   eth0    │            │   tap0    │
 └────┬──────┘  └────┬──────┘            └────┬──────┘
      │ veth         │ veth                   │ packets, as bytes in a file
 ┌────┴──────────────┴────┐              ┌────┴────────┐
 │ bridge  +  NAT         │  root's      │ slirp4netns │  an ordinary program of yours
 └───────────┬────────────┘  network     └────┬────────┘
             │                                │ ordinary sockets
         the world                        the world
~~~

The messenger is a trick worth knowing. A `tap` card has no cable. Whatever the container sends arrives as bytes in a program, and `slirp4netns` is that program. It reads "a TCP packet to 93.184.x.x, port 80", and does what any program may do: it opens a socket to that address. It answers the container with packets that look as if they came from there.

The other direction, from the world to the container, needs one more fact:

**A socket belongs to the network in which it was made, and not to the process that holds it.** So a process can hold two sockets from two worlds, and pass the bytes from one to the other. That's all a "published port" is.

## The pattern

**Give the least, and name the exceptions.** A container that needs no network gets none. If it needs one, it reaches the world, but not what's private to your machine. If the world should reach it, you say which port, and "the world" means this machine, until you write something else. Every one of these is a single line in the code. Every one has been the wrong way round in some well-known tool.

## Build it

You need one more program: `sudo apt install slirp4netns`.

### Step 1: With a cable, by hand

A new network, from inside:

~~~bash
unshare -rn sh -c 'ip -br addr; ping -c 1 127.0.0.1'
~~~

~~~text
lo               DOWN           
ping: connect: Network is unreachable
~~~

It can't even reach itself. That has broken many a test that worked everywhere else.

Now two containers and a bridge. You can't have one in the machine's network, so you make a "house" first: a namespace that's yours, in which the containers' namespaces are guests.

~~~bash
export rb=$PWD/runbox/target/debug/rb; unshare -rmn bash
ip link set lo up; ip link add br0 type bridge; ip addr add 10.88.0.1/24 dev br0; ip link set br0 up

$rb run alpine:3.22 sh -c 'while :; do echo hello from two | nc -l -p 80; done' & two=$!
$rb run alpine:3.22 sh -c 'until nc -w 1 10.88.0.2 80 2>/dev/null; do sleep 0.2; done; ip addr show eth0 | head -1; sleep 60' & three=$!

plug() {
    pid=$(pgrep -P $1)
    ip link add v$2 type veth peer name eth0 netns $pid
    ip link set v$2 master br0 up
    nsenter -t $pid -U -n --preserve-credentials sh -c "ip addr add 10.88.0.$2/24 dev eth0; ip link set eth0 up"
}
plug $two 2; plug $three 3
~~~

~~~text
hello from two
2: eth0@if4: <BROADCAST,MULTICAST,UP,LOWER_UP,M-DOWN> mtu 1500 qdisc noqueue state UP qlen 1000
~~~

You know `veth` pairs from Cloud 01: a cable with two ends. One end is `eth0` in the container. The other is plugged into the **bridge**, which is a network switch made of software: it passes each packet on to the cable that leads to its address. With it, a third container needs one more cable, and not two. The runtime from the last lesson didn't have to change. End it with `kill $two $three` and `exit`.

Why did the containers have to be started from inside the house?

<details>
<summary>Answer</summary>

To put one end of a cable into a container's network, you need power over that network. You have it over namespaces that belong to yours. Two containers started from your normal shell are neighbours, and neither has power over the other. Started from inside the house, both are its children.

</details>

<details>
<summary>Optional: a way out of the house</summary>

The house has a bridge and no door. Give it the messenger as a door, and let it do **NAT**: it replaces the container's address in each packet with its own, because nobody outside knows the way to 10.88.0.3, and changes it back in the answers. In the house, `echo $$` gives you its process ID. In a *second* terminal:

~~~bash
slirp4netns --configure --mtu=65520 --disable-host-loopback PID tap0
~~~

And in the house, while the containers run:

~~~bash
sysctl -w net.ipv4.ip_forward=1
nft add table ip nat
nft 'add chain ip nat out { type nat hook postrouting priority 100; }'
nft add rule ip nat out oifname tap0 masquerade
pid=$(pgrep -P $three)
nsenter -t $pid -U -n --preserve-credentials ip route add default via 10.88.0.1
nsenter -t $pid -U -n --preserve-credentials curl -sI http://1.1.1.1 | head -1
~~~

You get an answer from the other side of the internet, through a cable, a bridge, a NAT, and a program. Rootless Docker is built like this: one house for all containers, and one messenger at its door. As root, you'd leave out the house, and the door would be the machine's own network card. The rest is the same.

</details>

### Step 2: Switch on `lo`

The runtime takes the second way. First the kernel's part:

<!-- edit: runbox/src/sys.rs -->
~~~rust
use std::fs::File;
use std::io;
use std::os::fd::{AsRawFd, BorrowedFd, FromRawFd, OwnedFd};
~~~

Replace it with:

~~~rust
use std::fs::File;
use std::io::{self, Write};
use std::os::fd::{AsRawFd, BorrowedFd, FromRawFd, OwnedFd};
~~~

<!-- edit: runbox/src/sys.rs -->
~~~rust
    check(set as c_long).map(drop)
}
~~~

Replace it with:

~~~rust
    check(set as c_long).map(drop)
}

/// Switches on the network card called `lo`. A new network has one, and it's off.
pub fn loopback() -> io::Result<()> {
    // SAFETY: every field of this C struct may be zero. The name fits, with a zero after it, and
    // the socket is ours to close.
    unsafe {
        let mut request: libc::ifreq = std::mem::zeroed();
        request.ifr_name[0] = b'l' as libc::c_char;
        request.ifr_name[1] = b'o' as libc::c_char;
        request.ifr_ifru.ifru_flags = libc::IFF_UP as i16;
        let kind = libc::SOCK_DGRAM | libc::SOCK_CLOEXEC;
        let socket = check(libc::socket(libc::AF_INET, kind, 0) as c_long)?;
        let socket = OwnedFd::from_raw_fd(socket as c_int);
        let done = libc::ioctl(socket.as_raw_fd(), libc::SIOCSIFFLAGS, &raw const request);
        check(done as c_long).map(drop)
    }
}

/// Moves this process into another one's network. It has to become a user of that process's
/// world first, and only a process with a single thread can do that.
pub fn join_network(pid: libc::pid_t) -> io::Result<()> {
    let [user, net] = ["user", "net"].map(|kind| File::open(format!("/proc/{pid}/ns/{kind}")));
    for (namespace, kind) in [(user?, libc::CLONE_NEWUSER), (net?, libc::CLONE_NEWNET)] {
        // SAFETY: only numbers, and the descriptor is open.
        check(unsafe { libc::setns(namespace.as_raw_fd(), kind) } as c_long)?;
    }
    Ok(())
}

/// Puts a file with these contents in the place of whatever has that name. `new` is a name for it
/// until it's complete. Other containers may share the directory, so nobody else may use that.
pub fn replace(path: &CStr, new: &CStr, contents: &[u8]) -> io::Result<()> {
    let flags = libc::O_CREAT | libc::O_EXCL | libc::O_WRONLY | libc::O_CLOEXEC;
    // SAFETY: a string that ends in zero. The descriptor is ours to close.
    let mut file = unsafe {
        let fd = check(libc::open(new.as_ptr(), flags, 0o644) as c_long)?;
        File::from_raw_fd(fd as c_int)
    };
    file.write_all(contents)?;
    // SAFETY: two strings that end in zero.
    check(unsafe { libc::rename(new.as_ptr(), path.as_ptr()) } as c_long).map(drop)
}
~~~

- `loopback` runs in the child, so it can't start `ip`. It's one `ioctl` with a small struct.
- `join_network` is `nsenter` in a few lines. The order matters: first the user namespace, because that gives you the power to enter the other. The kernel allows it only for a process with a single thread. Otherwise two threads of one process would be different users.
- `replace` is the pattern from lesson 05 again: write under another name, then rename. The first version removed the old file and made a new one. It failed as soon as two tests used the same root at the same time: `File exists`.

### Step 3: Two helpers

<!-- file: runbox/src/net.rs -->
~~~rust
//! Connects a container to the world, with no more powers than you have.

use std::io::{self, BufReader, Read, Write};
use std::net::{Ipv4Addr, Shutdown, SocketAddr, TcpListener, TcpStream};
use std::os::fd::{AsFd, OwnedFd};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::process::{Child, Command, exit};
use std::str::FromStr;
use std::thread;
use std::time::Duration;

use crate::sys;

/// The addresses that slirp4netns uses. The container is 100, and 3 answers questions about names.
const CONTAINER: Ipv4Addr = Ipv4Addr::new(10, 0, 2, 100);

/// What the container has to know. Images leave these files to the runtime.
pub const FILES: [(&str, &str); 2] = [
    ("/etc/resolv.conf", "nameserver 10.0.2.3\n"),
    ("/etc/hosts", "127.0.0.1 localhost\n::1 localhost\n"),
];

#[derive(Clone, Debug)]
pub struct Network {
    pub ports: Vec<Port>,
    /// A program that calls `forward` when it's started with the arguments `forward PID PORT`.
    pub helper: PathBuf,
}

/// A port of this machine that leads to one of the container's.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Port {
    pub ours: SocketAddr,
    pub theirs: u16,
}

impl FromStr for Port {
    type Err = ();

    /// `8080:80`, or `ADDRESS:8080:80`. Without an address, only this machine can connect.
    fn from_str(s: &str) -> Result<Port, ()> {
        let (ours, theirs) = s.rsplit_once(':').ok_or(())?;
        let ours = match ours.parse() {
            Ok(port) => SocketAddr::from((Ipv4Addr::LOCALHOST, port)),
            Err(_) => ours.parse().map_err(drop)?,
        };
        let theirs = theirs.parse().map_err(drop)?;
        Ok(Port { ours, theirs })
    }
}

impl Network {
    /// Takes the ports. It comes before the container, so that a port that's in use is an early
    /// and clear error.
    pub fn listen(&self) -> io::Result<Vec<TcpListener>> {
        let listen = |port: &Port| {
            TcpListener::bind(port.ours)
                .map_err(|e| io::Error::new(e.kind(), format!("{}: {e}", port.ours)))
        };
        self.ports.iter().map(listen).collect()
    }

    /// Connects the container whose first process is `pid`.
    pub fn connect(&self, pid: libc::pid_t, listeners: Vec<TcpListener>) -> io::Result<Helpers> {
        let mut helpers = Helpers(vec![slirp(pid)?]);
        for (listener, port) in listeners.into_iter().zip(&self.ports) {
            let (ours, theirs) = UnixStream::pair()?;
            let mut command = Command::new(&self.helper);
            command
                .args(["forward", &pid.to_string(), &port.theirs.to_string()])
                .stdin(OwnedFd::from(listener))
                .stdout(OwnedFd::from(theirs));
            let helper = Helper::start(command, &ours)?;
            helpers.0.push(helper.with(ours.into()));
        }
        Ok(helpers)
    }
}

/// The processes that work for one container. They end when this is dropped, and also when we
/// die, because then the other end of `alive` closes.
pub struct Helpers(Vec<Helper>);

struct Helper {
    child: Child,
    alive: Option<OwnedFd>,
}

impl Helper {
    /// Starts it, and waits until it writes something to say that it's ready.
    fn start(mut command: Command, mut ready: impl Read) -> io::Result<Helper> {
        let child = command.spawn()?;
        drop(command); // or we'd hold the other end of `ready` too, and wait for ourselves
        let helper = Helper { child, alive: None };
        match ready.read_exact(&mut [0]) {
            Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => {
                Err(io::Error::other("it ended at once"))
            }
            result => result.map(|()| helper),
        }
    }

    fn with(mut self, alive: OwnedFd) -> Helper {
        self.alive = Some(alive);
        self
    }
}

impl Drop for Helper {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Gives the container a network card whose other end is a program: slirp4netns. It reads the
/// packets, and does with ordinary sockets what they ask for.
fn slirp(pid: libc::pid_t) -> io::Result<Helper> {
    // It says a lot on its standard output, so the word that it's ready comes on 3.
    let line = "exec slirp4netns --configure --mtu=65520 --disable-host-loopback \
                --ready-fd=3 --exit-fd=0 $0 tap0 3>&1 >/dev/null 2>&1";
    let (theirs, alive) = io::pipe()?;
    let (ready, say) = io::pipe()?;
    let mut command = Command::new("sh");
    command.args(["-c", line, &pid.to_string()]);
    command.stdin(theirs).stdout(say);
    match Helper::start(command, ready) {
        Ok(helper) => Ok(helper.with(alive.into())),
        Err(e) => {
            let message = format!("slirp4netns: {e}. Is it installed?");
            Err(io::Error::new(e.kind(), message))
        }
    }
}

/// What the helper for a port does. Its standard input is a socket that listens on our side.
/// Then it moves into the container's network. The socket doesn't mind: it belongs to the
/// network in which it was made. And the ones we make from now on belong to the container's.
pub fn forward(pid: libc::pid_t, port: u16) -> io::Result<()> {
    let listener = TcpListener::from(io::stdin().as_fd().try_clone_to_owned()?);
    let mut starter = UnixStream::from(io::stdout().as_fd().try_clone_to_owned()?);
    sys::join_network(pid)?;
    starter.write_all(b"!")?;
    thread::spawn(move || {
        let _ = starter.read(&mut [0]); // it never writes, so this is the end of it
        exit(0)
    });
    for client in listener.incoming() {
        match client {
            Ok(client) => drop(thread::spawn(move || relay(&client, port))),
            Err(_) => thread::sleep(Duration::from_millis(100)), // too many open files, perhaps
        }
    }
    Ok(())
}

fn relay(client: &TcpStream, port: u16) -> io::Result<()> {
    // Not 127.0.0.1. Many servers trust that address, and our clients can be anybody.
    let server = TcpStream::connect((CONTAINER, port))?;
    for stream in [client, &server] {
        stream.set_nodelay(true)?; // whoever sent it has decided when
    }
    thread::scope(|s| {
        s.spawn(|| pass_on(client, &server));
        pass_on(&server, client);
    });
    Ok(())
}

/// Passes on everything, and the end too. The other direction may have more to say.
fn pass_on(from: &TcpStream, mut to: &TcpStream) {
    // `io::copy` alone would take 8 KB at a time.
    let mut from = BufReader::with_capacity(256 << 10, from);
    let _ = io::copy(&mut from, &mut to);
    let _ = to.shutdown(Shutdown::Write);
}
~~~

Follow one published port:

1. `listen` takes the port, before there's a container. If it's in use, you hear about it now.
2. `connect` starts our own program again, with the listening socket as its *standard input*. A socket is a file descriptor like any other, and that's the simplest way to hand one over.
3. `forward` moves into the container's network. The listening socket stays what it was: a door in your machine's network.
4. For each client, `relay` makes a second socket. That one is made in the container's network.

Why a process of its own, and not a thread? See `join_network`: the runtime may have threads, and it can't leave its own world while it works for ten others.

**How does a helper know when to stop?** `rb` could kill it, and does. But `rb` may be killed itself. So every helper holds one end of a connection to `rb`, and reads from it. Nothing ever comes. If `rb` ends, for whatever reason, the kernel closes the other end, and the helper wakes up. It's the lock from lesson 06 in another form: let the kernel tell you who's alive.

<!-- edit: runbox/src/root.rs -->
~~~rust
    LeaveOldRoot,
}
~~~

Replace it with:

~~~rust
    LeaveOldRoot,
    /// A file of the runtime's, instead of whatever the image has there. First the path, then a
    /// name for it while it's written.
    Replace(CString, CString, &'static str),
}
~~~

<!-- edit: runbox/src/root.rs -->
~~~rust
            Step::LeaveOldRoot => sys::leave_old_root(),
        }
~~~

Replace it with:

~~~rust
            Step::LeaveOldRoot => sys::leave_old_root(),
            Step::Replace(path, new, contents) => sys::replace(path, new, contents.as_bytes()),
        }
~~~

<!-- edit: runbox/src/root.rs -->
~~~rust
            Step::LeaveOldRoot => write!(f, "leave the old root"),
        }
~~~

Replace it with:

~~~rust
            Step::LeaveOldRoot => write!(f, "leave the old root"),
            Step::Replace(path, ..) => write!(f, "write {path:?}"),
        }
~~~

<!-- edit: runbox/src/stack.rs -->
~~~rust

fn new_id() -> io::Result<String> {
    let mut id = [0; 6];
~~~

Replace it with:

~~~rust

pub(crate) fn new_id() -> io::Result<String> {
    let mut id = [0; 6];
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
use crate::limit::{Group, Limits, Usage};
use crate::root::{self, Root};
use crate::sys::{self, Side};
~~~

Replace it with:

~~~rust
use crate::limit::{Group, Limits, Usage};
use crate::net::{self, Helpers, Network};
use crate::root::{self, Root};
use crate::stack::new_id;
use crate::sys::{self, Side};
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
    pub limits: Limits,
}
~~~

Replace it with:

~~~rust
    pub limits: Limits,
    /// `None` means that the container can only talk to itself.
    pub network: Option<Network>,
}
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
            limits: Limits::default(),
        }
~~~

Replace it with:

~~~rust
            limits: Limits::default(),
            network: None,
        }
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
    Hostname(CString),
    Fs(root::Step),
~~~

Replace it with:

~~~rust
    Hostname(CString),
    Loopback,
    Fs(root::Step),
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
            Step::Hostname(name) => sys::set_hostname(name),
            Step::Fs(step) => step.run(),
~~~

Replace it with:

~~~rust
            Step::Hostname(name) => sys::set_hostname(name),
            Step::Loopback => sys::loopback(),
            Step::Fs(step) => step.run(),
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
            Step::Hostname(name) => write!(f, "set the hostname to {name:?}"),
            Step::Fs(step) => step.fmt(f),
~~~

Replace it with:

~~~rust
            Step::Hostname(name) => write!(f, "set the hostname to {name:?}"),
            Step::Loopback => write!(f, "switch on lo"),
            Step::Fs(step) => step.fmt(f),
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
        Step::Hostname(c_string(&spec.hostname)?),
    ];
~~~

Replace it with:

~~~rust
        Step::Hostname(c_string(&spec.hostname)?),
        Step::Loopback,
    ];
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
    );
    steps.push(Step::Enter(c_string(&spec.directory)?));
~~~

Replace it with:

~~~rust
    );
    if spec.network.is_some() {
        steps.push(Step::Fs(root::Step::Directory(c"/etc")));
        for (path, contents) in net::FILES {
            let new = c_string(&format!("{path}.{}", new_id()?))?;
            let step = root::Step::Replace(c_string(path)?, new, contents);
            steps.push(Step::Fs(step));
        }
    }
    steps.push(Step::Enter(c_string(&spec.directory)?));
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
    group: Option<Group>,
}
~~~

Replace it with:

~~~rust
    group: Option<Group>,
    helpers: Option<Helpers>,
}
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
    };
    let (go, mut say_go) = io::pipe()?;
~~~

Replace it with:

~~~rust
    };
    let listeners = spec.network.as_ref().map(Network::listen).transpose()?;
    let (go, mut say_go) = io::pipe()?;
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
    drop((go, report)); // the child has its own copies
    let running = Running { pid, handle, group };
    let started = map_ids(pid)
        .and_then(|()| say_go.write_all(b"!"))
~~~

Replace it with:

~~~rust
    drop((go, report)); // the child has its own copies
    let mut running = Running {
        pid,
        handle,
        group,
        helpers: None,
    };
    let started = map_ids(pid)
        .and_then(|()| {
            // The container has its network now, and hasn't started yet. So the program never
            // sees a world without one.
            if let (Some(network), Some(listeners)) = (&spec.network, listeners) {
                running.helpers = Some(network.connect(pid, listeners)?);
            }
            Ok(())
        })
        .and_then(|()| say_go.write_all(b"!"))
~~~

The best place for all this was there already. Since lesson 01, the child waits for a word from its parent. The parent now says it after the network is up. So the program never sees a moment without one, and needs no "wait for the network" script.

<!-- edit: runbox/src/lib.rs -->
~~~rust
pub mod limit;
pub mod registry;
~~~

Replace it with:

~~~rust
pub mod limit;
pub mod net;
pub mod registry;
~~~

<!-- edit: runbox/src/main.rs -->
~~~rust
use runbox::limit::{Limits, Usage, bytes};
use runbox::root::Root;
~~~

Replace it with:

~~~rust
use runbox::limit::{Limits, Usage, bytes};
use runbox::net::{self, Network, Port};
use runbox::root::Root;
~~~

<!-- edit: runbox/src/main.rs -->
~~~rust
    }
    let Some(options) = parse(&args) else {
~~~

Replace it with:

~~~rust
    }
    if let [verb, pid, port] = &args[..]
        && let ("forward", Ok(pid), Ok(port)) = (verb.as_str(), pid.parse(), port.parse())
    {
        // Not for people: this is what we start for each published port.
        if let Err(e) = net::forward(pid, port) {
            eprintln!("rb: port {port}: {e}");
        }
        exit(1)
    }
    let Some(options) = parse(&args) else {
~~~

<!-- edit: runbox/src/main.rs -->
~~~rust
        eprintln!("       rb run [OPTION...] ./DIRECTORY PROGRAM [ARGUMENT...]");
        eprintln!("options: --memory SIZE, --cpus N, --pids N, --usage, --volume DIRECTORY:PATH");
        exit(2)
~~~

Replace it with:

~~~rust
        eprintln!("       rb run [OPTION...] ./DIRECTORY PROGRAM [ARGUMENT...]");
        eprintln!("options: --memory SIZE, --cpus N, --pids N, --usage, --volume DIRECTORY:PATH,");
        eprintln!("         --network, --publish [ADDRESS:]PORT:PORT");
        exit(2)
~~~

<!-- edit: runbox/src/main.rs -->
~~~rust
    volumes: Vec<(PathBuf, String)>,
    /// An image's name, or a directory.
~~~

Replace it with:

~~~rust
    volumes: Vec<(PathBuf, String)>,
    network: bool,
    ports: Vec<Port>,
    /// An image's name, or a directory.
~~~

<!-- edit: runbox/src/main.rs -->
~~~rust
            "--usage" => options.usage = true,
            "--volume" => {
~~~

Replace it with:

~~~rust
            "--usage" => options.usage = true,
            "--network" => options.network = true,
            "--publish" => options.ports.push(args.next()?.parse().ok()?),
            "--volume" => {
~~~

<!-- edit: runbox/src/main.rs -->
~~~rust
    spec.limits = options.limits.clone();
    spec.cgroups = env::var_os("RB_CGROUP").map(Into::into);
    // Before the start, or a signal could come too early to be passed on.
    let stops = sys::catch(&[libc::SIGTERM, libc::SIGINT])?;
~~~

Replace it with:

~~~rust
    spec.limits = options.limits.clone();
    if options.network || !options.ports.is_empty() {
        spec.network = Some(Network {
            ports: options.ports.clone(),
            helper: "/proc/self/exe".into(), // this program, even if there's a newer one by now
        });
    }
    spec.cgroups = env::var_os("RB_CGROUP").map(Into::into);
    // Before the start, or a signal could come too early to be passed on. The helpers inherit
    // this. So Ctrl-C doesn't end the network while the program is still saying goodbye.
    let stops = sys::catch(&[libc::SIGTERM, libc::SIGINT])?;
~~~

~~~bash
cargo build --manifest-path runbox/Cargo.toml
lab/scope.sh $rb run --network alpine:3.22 sh -c \
  'ip addr show tap0 | grep inet; cat /etc/resolv.conf; wget -qO- http://example.com | grep -o "<title>.*</title>"'
~~~

<!-- run: cargo build --manifest-path runbox/Cargo.toml -->

~~~text
    inet 10.0.2.100/24 brd 10.0.2.255 scope global tap0
    inet6 fe80::d807:24ff:febb:25cb/64 scope link tentative 
nameserver 10.0.2.3
<title>Example Domain</title>
~~~

### Step 4: Talk to Redis

~~~bash
lab/scope.sh $rb run --publish 16379:6379 redis:7-alpine /usr/local/bin/redis-server --save ''
~~~

In a second terminal (`bash` can open a connection by itself):

~~~bash
bash -c 'exec 3<>/dev/tcp/127.0.0.1/16379; printf "PING\r\nCLIENT INFO\r\nQUIT\r\n" >&3; cat <&3' |
  grep -oE '^\+PONG| addr=[^ ]*'
~~~

~~~text
+PONG
 addr=10.0.2.100:35490
~~~

There's the answer that this module has been working towards. Now look at who's involved:

~~~bash
ss -ltnp | grep 16379; pgrep -af 'forward|slirp4netns'
~~~

~~~text
LISTEN 0 128 127.0.0.1:16379 0.0.0.0:* users:(("exe",pid=1470181,fd=3),("exe",pid=1470181,fd=0))
1470179 slirp4netns --configure --mtu=65520 --disable-host-loopback --ready-fd=3 --exit-fd=0 1470178 tap0
1470181 /proc/self/exe forward 1470178 6379
~~~

Port 16379 is open at `127.0.0.1`, and nowhere else. Docker's `-p 16379:6379` opens it at *every* address of the machine, and writes its own firewall rules for it. Many databases have been found on the internet by people who weren't supposed to, because their owners read `-p` as "for me". Here you'd have to write `--publish 0.0.0.0:16379:6379`, and mean it.

### Step 5: Test it

The tests need a server and a client in the container. So the crate gets a second, small program:

<!-- edit: runbox/Cargo.toml -->
~~~toml

[dependencies]
~~~

Replace it with:

~~~toml

# Runs in containers, for the tests.
[[bin]]
name = "peer"
path = "tests/common/peer.rs"

[dependencies]
~~~

<!-- file: runbox/tests/common/peer.rs -->
~~~rust
//! A server and a client to put into containers.
//!
//! - `peer serve ADDRESS` greets every client with the client's own address, sends back what it
//!   gets, and says "end" when the client has finished.
//! - `peer ask ADDRESS` says "hello", and prints what comes back, or what went wrong.

use std::env;
use std::io::{self, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream, ToSocketAddrs};
use std::thread;
use std::time::Duration;

fn main() {
    let args: Vec<String> = env::args().collect();
    let done = match args[1].as_str() {
        "serve" => serve(&args[2]),
        _ => ask(&args[2]).map(|answer| print!("{answer}")),
    };
    if let Err(e) = done {
        println!("{e}");
    }
}

fn serve(address: &str) -> io::Result<()> {
    let listener = TcpListener::bind(address)?;
    println!("ready");
    for client in listener.incoming() {
        let mut client = client?;
        thread::spawn(move || -> io::Result<()> {
            writeln!(client, "{}", client.peer_addr()?.ip())?;
            io::copy(&mut client.try_clone()?, &mut client)?;
            client.write_all(b"end\n")
        });
    }
    Ok(())
}

fn ask(address: &str) -> io::Result<String> {
    let address = address
        .to_socket_addrs()?
        .next()
        .ok_or(io::ErrorKind::NotFound)?;
    let mut server = TcpStream::connect_timeout(&address, Duration::from_secs(2))?;
    server.write_all(b"hello\n")?;
    server.shutdown(Shutdown::Write)?;
    let mut answer = String::new();
    server.read_to_string(&mut answer)?;
    Ok(answer)
}
~~~

<!-- edit: runbox/tests/common/mod.rs -->
~~~rust
    let _ = std::fs::remove_dir_all(root);
    let made = Command::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../lab/rootfs.sh"))
        .arg(root)
        .args(PROGRAMS)
        .status();
    assert!(made.unwrap().success());
}
~~~

Replace it with:

~~~rust
    let _ = std::fs::remove_dir_all(root);
    add_programs(root, &PROGRAMS);
}

/// Copies programs into a root, by name or by path, with the libraries that they need.
pub fn add_programs(root: &Path, programs: &[&str]) {
    let script = concat!(env!("CARGO_MANIFEST_DIR"), "/../lab/rootfs.sh");
    let done = Command::new(script).arg(root).args(programs).status();
    assert!(done.unwrap().success());
}
~~~

<!-- file: runbox/tests/net.rs -->
~~~rust
//! What a container can reach, and who can reach it.

mod common;

use std::fs;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream, UdpSocket};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdout, Command, Stdio};
use std::sync::OnceLock;
use std::thread;
use std::time::{Duration, Instant};

use runbox::net::{Network, Port};
use runbox::start::{Spec, start};

fn root() -> &'static Path {
    static ROOT: OnceLock<PathBuf> = OnceLock::new();
    ROOT.get_or_init(|| {
        let root = common::fresh_root("net");
        common::add_programs(&root, &[env!("CARGO_BIN_EXE_peer")]);
        root
    })
}

fn rb(options: &[&str], command: &[&str]) -> Command {
    let mut rb = Command::new(env!("CARGO_BIN_EXE_rb"));
    rb.arg("run").args(options).arg(root()).args(command);
    rb
}

fn output(options: &[&str], script: &str) -> String {
    let out = rb(options, &["sh", "-c", script]).output().unwrap();
    assert!(out.status.success(), "{out:?}");
    String::from_utf8(out.stdout).unwrap()
}

/// A container with a server on port 80. Ends when dropped.
struct Server {
    rb: Child,
    address: SocketAddr,
    _output: BufReader<ChildStdout>, // if nobody could read it, writing would be an error
}

impl Server {
    fn start(command: &[&str]) -> Server {
        let port = free_port();
        let mut rb = rb(&["--publish", &format!("{port}:80")], command);
        let mut rb = rb.stdout(Stdio::piped()).spawn().unwrap();
        let mut output = BufReader::new(rb.stdout.take().unwrap());
        let mut line = String::new();
        output.read_line(&mut line).unwrap();
        assert_eq!(line, "ready\n");
        let address = ([127, 0, 0, 1], port).into();
        Server {
            rb,
            address,
            _output: output,
        }
    }

    fn connect(&self) -> TcpStream {
        let stream = TcpStream::connect(self.address).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        stream
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.rb.kill();
        let _ = self.rb.wait();
    }
}

/// Nobody uses this one now. Somebody else could take it before we do, but hardly ever does.
fn free_port() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.local_addr().unwrap().port()
}

#[test]
fn ports_are_read() {
    let port = |ours: &str, theirs| Port {
        ours: ours.parse().unwrap(),
        theirs,
    };
    assert_eq!("8080:80".parse(), Ok(port("127.0.0.1:8080", 80)));
    assert_eq!("0.0.0.0:1:2".parse(), Ok(port("0.0.0.0:1", 2)));
    assert_eq!("[::1]:1:2".parse(), Ok(port("[::1]:1", 2)));
    for wrong in [
        "",
        "80",
        "80:",
        ":80",
        "a:80",
        "80:99999",
        "localhost:80:80",
    ] {
        assert!(wrong.parse::<Port>().is_err(), "{wrong}");
    }
}

#[test]
fn without_a_network_it_can_talk_to_itself_and_nobody_else() {
    let script = "peer serve 127.0.0.1:80 & sleep 0.2; peer ask 127.0.0.1:80; peer ask 10.0.2.2:80";
    let out = output(&[], script);
    let lines: Vec<&str> = out.lines().collect();
    assert_eq!(lines[..4], ["ready", "127.0.0.1", "hello", "end"]);
    assert!(lines[4].contains("unreachable"), "{out}");
}

#[test]
fn a_published_port_leads_to_the_server() {
    let server = Server::start(&["peer", "serve", "0.0.0.0:80"]);
    let sent: Vec<u8> = (0..1_000_000_u32).map(|i| (i % 251) as u8).collect();
    thread::scope(|s| {
        for _ in 0..8 {
            s.spawn(|| {
                let mut stream = server.connect();
                let mut writer = stream.try_clone().unwrap();
                let sent = &sent;
                s.spawn(move || {
                    writer.write_all(sent).unwrap();
                    writer.shutdown(Shutdown::Write).unwrap();
                });
                let mut got = Vec::new();
                stream.read_to_end(&mut got).unwrap();
                // The server must not take us for a program of its own container.
                let got = got
                    .strip_prefix(b"10.0.2.100\n")
                    .expect("an address, but not 127.0.0.1");
                // And we've finished sending long before, but could still hear all of this.
                assert_eq!(got.strip_suffix(b"end\n"), Some(&sent[..]));
            });
        }
    });
}

#[test]
fn it_is_published_for_this_machine_only() {
    let server = Server::start(&["peer", "serve", "0.0.0.0:80"]);
    // All of 127.x.x.x is this machine, but the port is open at one address.
    let other = SocketAddr::from(([127, 0, 0, 2], server.address.port()));
    assert!(TcpStream::connect(other).is_err());
}

#[test]
fn a_client_without_a_server_hears_about_it_and_the_next_one_is_served() {
    let late = "echo ready; sleep 0.5; exec peer serve 0.0.0.0:80";
    let server = Server::start(&["sh", "-c", late]);
    let mut answer = Vec::new();
    // Our side accepts at once. Then it finds nobody inside, and closes.
    let _ = server.connect().read_to_end(&mut answer);
    assert_eq!(answer, b"");
    thread::sleep(Duration::from_secs(1));
    let mut stream = server.connect();
    stream.shutdown(Shutdown::Write).unwrap();
    stream.read_to_end(&mut answer).unwrap();
    assert_eq!(answer, b"10.0.2.100\nend\n");
}

/// Our address in the network outside, if there's one. Nothing is sent.
fn our_address() -> Option<std::net::IpAddr> {
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("192.0.2.1:9").ok()?;
    Some(socket.local_addr().ok()?.ip())
}

#[test]
fn it_reaches_the_outside_but_not_what_is_private_to_this_machine() {
    let greet = |address: &str| {
        let listener = TcpListener::bind(address).unwrap();
        let port = listener.local_addr().unwrap().port();
        thread::spawn(move || {
            for client in listener.incoming() {
                let mut client = client.unwrap();
                // Hang up on somebody who's still talking, and TCP may drop your answer too.
                let _ = client.read_to_end(&mut Vec::new());
                let _ = client.write_all(b"found\n");
            }
        });
        port
    };
    // 10.0.2.2 is this machine, as the container sees it.
    let private = greet("127.0.0.1:0");
    let out = output(&["--network"], &format!("peer ask 10.0.2.2:{private}"));
    assert!(!out.contains("found"), "{out}");
    let Some(address) = our_address() else {
        eprintln!("this machine has no network, so there's no outside to reach");
        return;
    };
    let public = greet("0.0.0.0:0");
    let out = output(&["--network"], &format!("peer ask {address}:{public}"));
    assert_eq!(out, "found\n");
}

#[test]
fn it_knows_who_to_ask_for_names() {
    let script = "cat /etc/resolv.conf; peer serve localhost:80 & sleep 0.2; peer ask localhost:80";
    let out = output(&["--network"], script);
    assert!(out.starts_with("nameserver 10.0.2.3\n"), "{out}");
    assert!(out.ends_with("hello\nend\n"), "{out}");
}

#[test]
fn a_port_in_use_is_an_error_before_anything_starts() {
    let taken = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = taken.local_addr().unwrap().port();
    let out = rb(&["--publish", &format!("{port}:80")], &["echo", "started"])
        .output()
        .unwrap();
    let error = String::from_utf8_lossy(&out.stderr);
    assert_eq!((out.status.code(), out.stdout.len()), (Some(125), 0));
    assert!(
        error.contains(&format!("127.0.0.1:{port}: Address already in use")),
        "{error}"
    );
}

/// Processes with this in their command line.
fn processes(with: &str) -> usize {
    let entries = fs::read_dir("/proc").unwrap().flatten();
    let lines = entries.filter_map(|e| fs::read(e.path().join("cmdline")).ok());
    lines
        .filter(|l| String::from_utf8_lossy(l).replace('\0', " ").contains(with))
        .count()
}

#[test]
fn the_helpers_go_with_the_container_even_if_rb_is_killed() {
    let mut server = Server::start(&["peer", "serve", "0.0.0.0:80"]);
    let children = format!("/proc/{0}/task/{0}/children", server.rb.id());
    let children = fs::read_to_string(children).unwrap();
    let container = children.split(' ').next().unwrap();
    let helpers = [
        format!("forward {container} "),
        format!("--exit-fd=0 {container} "),
    ];
    for helper in &helpers {
        assert_eq!(processes(helper), 1, "{helper}");
    }
    server.rb.kill().unwrap();
    server.rb.wait().unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while helpers.iter().any(|h| processes(h) > 0) {
        assert!(Instant::now() < deadline, "still there");
        thread::sleep(Duration::from_millis(10));
    }
    let free: io::Result<TcpListener> = TcpListener::bind(server.address);
    free.unwrap();
}

/// Processes of ours that have ended, and that nobody has asked about.
fn zombies() -> usize {
    let us = format!(") Z {} ", std::process::id());
    let entries = fs::read_dir("/proc").unwrap().flatten();
    let about = entries.filter_map(|e| fs::read_to_string(e.path().join("stat")).ok());
    about.filter(|stat| stat.contains(&us)).count()
}

#[test]
fn a_program_that_starts_many_containers_collects_their_helpers() {
    let mut spec = Spec::new(root(), &["true"]);
    let ours = SocketAddr::from(([127, 0, 0, 1], 0)); // 0 means any that's free
    spec.network = Some(Network {
        ports: vec![Port { ours, theirs: 80 }],
        helper: env!("CARGO_BIN_EXE_rb").into(),
    });
    for _ in 0..3 {
        start(&spec).unwrap().wait().unwrap();
    }
    let deadline = Instant::now() + Duration::from_secs(2); // other tests have children too
    while zombies() > 0 {
        assert!(Instant::now() < deadline, "{} are left", zombies());
        thread::sleep(Duration::from_millis(10));
    }
}
~~~

~~~bash
lab/scope.sh cargo test --manifest-path runbox/Cargo.toml
~~~

<!-- run: cargo fmt --manifest-path runbox/Cargo.toml --check && cargo clippy --quiet --manifest-path runbox/Cargo.toml --all-targets -- -D warnings && lab/scope.sh cargo test --manifest-path runbox/Cargo.toml -->

`a_published_port_leads_to_the_server` sends a megabyte over each of eight connections, *finishes sending*, and then still wants to hear everything. TCP has two directions, and each has its own end. A forwarder that closes both when one is done loses data, but only sometimes, and only with some programs.

One of my tests failed twice in eight runs. Its little server answered without reading what the client had said, and hung up. If there's unread data, TCP doesn't say goodbye politely. It sends a reset, and that can overtake the answer. Find the comment in the test. **If a test fails sometimes, that's a finding**, and running it again is a way not to find it.

## Measure it

Every byte through a published port is copied twice more. What does that cost? A server on the machine itself, against the same one in a container:

| On the reference machine | Direct | Published |
|---|---|---|
| Round trip of one byte, median | 0.09 ms | 0.17 ms |
| New connection | 0.29 ms | 0.55 ms |
| Bulk data, with `io::copy` as it comes | 1,200 MB/s | **69 MB/s** |
| Bulk data, with a buffer of 256 KB | 1,200 MB/s | 1,000 MB/s |

The first version used `io::copy` alone, and all tests passed. It takes 8 KB at a time, and with `set_nodelay` each piece leaves at once. One line made it fifteen times faster, and the round trip stayed the same. Nobody would have seen it without a number to compare with.

Starting a container costs more too: 70 ms with a network, against 4 ms without. That's the time until `slirp4netns` is ready.

## Break it

**Open the private side.** Give your machine a secret that only it can read:

~~~bash
mkdir /tmp/l07 && echo "my private notes" > /tmp/l07/index.html
python3 -m http.server 8123 --bind 127.0.0.1 -d /tmp/l07 > /dev/null 2>&1 &
$rb run --network alpine:3.22 wget -T 3 -qO- http://10.0.2.2:8123/; echo "exit $?"
~~~

~~~text
wget: can't connect to remote host (10.0.2.2): Network unreachable
exit 1
~~~

Now remove `--disable-host-loopback` from `slirp` in `net.rs`, build, and ask again:

~~~text
my private notes
exit 0
~~~

`10.0.2.2` is slirp's name for your machine, and without that option it includes `127.0.0.1`. Think of what listens there on yours: a database without a password, a development server, perhaps the tool that controls your containers. "Only on localhost" is a wall that many programs rely on, and this is a door in it. Put the option back.

**Look like a friend.** In `relay`, connect to `Ipv4Addr::LOCALHOST` instead of `CONTAINER`. Build it, start Redis again, and ask for `CLIENT INFO`:

~~~text
 addr=127.0.0.1:40960
~~~

Everything works, and most tests pass. But Redis believes now that every client is a program in its own container. Many servers ask those for no password. Podman had this mistake when it ran without root, until 2021 (CVE-2021-20199). Which tests find it?

Put it back, and clean up:

~~~bash
kill %1; rm -r /tmp/l07
~~~

## What it can't do yet

- **The server doesn't see who's calling.** Every client seems to be `10.0.2.100`. Real tools pass the address on in a header (the PROXY protocol), or live with it.
- **Only TCP**, and no IPv6 inside.
- **Two containers can't talk to each other**, unless you build the house, or publish a port for each. The capstone does the latter.
- **The container is still root in its own world**, and has every power there. That's next.

## Check it

- 71 tests pass, and `net.rs` has ten of them.
- Redis in your container answers `PING` from outside.
- After it ends, `pgrep -af slirp4netns` shows nothing.
- You can say which network a socket belongs to, and why the forwarder may hold two from different ones.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `slirp4netns: it ended at once. Is it installed?` | It isn't. Or there's no `/dev/net/tun`. Start it by hand, as in Step 1, to see its own message |
| `Address already in use` | Another program has the port. `ss -ltnp` tells you which |
| The connection opens and closes at once | Our side accepts before we know if anybody listens inside. The server isn't ready, or listens on `127.0.0.1` in the container. It has to be `0.0.0.0` |
| Names aren't found, but `wget http://1.1.1.1` works | `/etc/resolv.conf`. `10.0.2.3` asks the server that your machine uses |
| `Operation not permitted` from `nsenter` or `ip link … netns` | You aren't in the house, or the container was started outside of it |
| `kill` does nothing to a helper | It inherits `rb`'s signal settings, so that Ctrl-C can't cut the network too early. End `rb` instead |

Next: [Take its powers away](08-take-its-powers-away.md).

Read more: [slirp4netns](https://github.com/rootless-containers/slirp4netns), whose page explains the design, and [network_namespaces(7)](https://man7.org/linux/man-pages/man7/network_namespaces.7.html).
