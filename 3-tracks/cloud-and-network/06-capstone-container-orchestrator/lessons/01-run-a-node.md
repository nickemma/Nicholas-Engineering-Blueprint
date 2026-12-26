# 01 Run a node

> Container orchestrator capstone · Week 1 · Time: ~5 h · Builds on: 00, [Cloud 05](../../05-containers-from-the-kernel-up/README.md)

## The problem

`rb run` starts a container and waits for its end. Then it's your turn. At three in the morning, that isn't a good plan.

"Start it again when it ends" sounds like one line of shell. But a container that ends at once would be started a hundred times a second. A container that hangs never ends, so nothing would start it. And when you no longer want it, something has to stop it, and be sure that it's gone.

## The mental model

The agent gets a **list of what should run**, and compares it with what does. It doesn't get orders like "start this" or "stop that".

~~~text
  the list            what runs               so the agent
  web-1  web-2        web-1                   starts web-2
  web-2               web-1  web-2            stops web-1
  web-2               web-2                   does nothing
~~~

An order can get lost, or arrive twice. A list can't do either: reading it again changes nothing, and if one reading fails, the next one makes up for it. Programs that work this way are called **level-triggered**, because they look at how things are, and not at what has just changed.

Every replica on the list has a thread of its own, and is in one of four states:

~~~text
             first good answer
  Starting ───────────────────▶ Ready
     ▲  │                         │ it ends, or gives 3 bad answers in a row
     │  └───────────┐             │
     │ a pause      ▼             │         no longer on the list
     └─────────── Waiting ◀───────┘         ─────────────────────▶ Stopping, then gone
~~~

## The pattern

**Say what should be, and repeat it.** Whoever wants a change writes down the result, not the steps. Whoever carries it out compares, takes one step, and compares again. You'll use this pattern in every lesson of this capstone.

## Build it

### Step 1: Teach `rb` to share

In [Cloud 05 lesson 03](../../05-containers-from-the-kernel-up/lessons/03-limit-what-it-uses.md) you saw what `cpu.max` does to a service at half its limit: it waits, although the processor is idle. An orchestrator needs something kinder. A replica that asked for a fifth of a processor should get *at least* that when the others are busy, and as much as it likes when they aren't.

That's a **weight**. The kernel shares out the processor in proportion to the weights of those who want it now. Two small changes to `rb`:

<!-- edit: runbox/src/limit.rs -->
~~~rust
    pub cpus: Option<f64>,   // seconds of processor time in each second
    pub pids: Option<u32>,   // processes and threads
~~~

Replace it with:

~~~rust
    pub cpus: Option<f64>,   // seconds of processor time in each second
    pub weight: Option<u32>, // its share when there isn't enough for everybody; 100 is normal
    pub pids: Option<u32>,   // processes and threads
~~~

<!-- edit: runbox/src/limit.rs -->
~~~rust
            group.set("cpu.max", format!("{quota} {PERIOD}"))?;
        }
~~~

Replace it with:

~~~rust
            group.set("cpu.max", format!("{quota} {PERIOD}"))?;
        }
        if let Some(weight) = limits.weight {
            group.set("cpu.weight", weight)?;
        }
~~~

<!-- edit: runbox/src/main.rs -->
~~~rust
        eprintln!(
            "options: --memory SIZE, --cpus N, --pids N, --usage, --volume DIRECTORY:PATH[:ro],"
        );
~~~

Replace it with:

~~~rust
        eprintln!(
            "options: --memory SIZE, --cpus N, --weight N, --pids N, --usage, --volume DIRECTORY:PATH[:ro],"
        );
~~~

<!-- edit: runbox/src/main.rs -->
~~~rust
            "--cpus" => limits.cpus = Some(args.next()?.parse().ok().filter(|n| *n >= 0.01)?),
            "--pids" => limits.pids = Some(args.next()?.parse().ok()?),
~~~

Replace it with:

~~~rust
            "--cpus" => limits.cpus = Some(args.next()?.parse().ok().filter(|n| *n >= 0.01)?),
            "--weight" => {
                let weight = args.next()?.parse().ok();
                limits.weight = Some(weight.filter(|n| (1..=10_000).contains(n))?)
            }
            "--pids" => limits.pids = Some(args.next()?.parse().ok()?),
~~~

Memory is different. Nobody can lend out memory and get it back a moment later. So it stays a hard limit.

### Step 2: Something to run

The service does nothing useful, but can misbehave in every way we need:

<!-- file: web/go.mod -->
~~~text
module switchyard/web

go 1.26
~~~

<!-- file: web/main.go -->
~~~go
// web is the service that our orchestrator runs. It does nothing useful, and can misbehave on request.
package main

import (
	"crypto/rand"
	"fmt"
	"log"
	"net/http"
	"strconv"
	"sync/atomic"
	"time"
)

// The linker sets these: go build -ldflags '-X main.version=v2'.
var (
	version = "dev"
	sick    = "" // with anything in it, /healthz says no from the start
)

func main() {
	log.SetFlags(0)
	me := rand.Text()[:5] // to tell the replicas apart
	var stuck atomic.Bool
	var eaten [][]byte
	number := func(r *http.Request) int {
		n, _ := strconv.Atoi(r.FormValue("n"))
		return n
	}
	http.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, "%s %s\n", version, me)
	})
	http.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		if sick != "" || stuck.Load() {
			http.Error(w, "not well", http.StatusInternalServerError)
		}
	})
	// Takes n milliseconds, like a request that waits for a database.
	http.HandleFunc("/slow", func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(time.Duration(number(r)) * time.Millisecond)
		fmt.Fprintf(w, "%s %s\n", version, me)
	})
	// Uses n milliseconds of processor time.
	http.HandleFunc("/burn", func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		for time.Since(start) < time.Duration(number(r))*time.Millisecond {
		}
		fmt.Fprintf(w, "%s %s\n", version, me)
	})
	// Takes n megabytes, and keeps them.
	http.HandleFunc("/eat", func(w http.ResponseWriter, r *http.Request) {
		more := make([]byte, number(r)<<20)
		for i := 0; i < len(more); i += 4096 {
			more[i] = 1
		}
		eaten = append(eaten, more)
	})
	http.HandleFunc("/stick", func(w http.ResponseWriter, r *http.Request) { stuck.Store(true) })
	http.HandleFunc("/crash", func(w http.ResponseWriter, r *http.Request) { log.Fatal("crashed, as you asked") })

	log.Printf("%s %s: listening", version, me)
	log.Fatal(http.ListenAndServe(":8080", nil)) // SIGTERM ends us at once, whatever we're doing
}
~~~

Look at the last line of `main`. This program doesn't handle `SIGTERM`, so it ends in the middle of whatever it's doing. Many real programs do the same. From lesson 05 on, the orchestrator has to make up for that.

A program without a C library is a whole image: one layer with one file. This small registry makes such images and serves them:

<!-- file: lab/registry.py -->
~~~python
"""An image registry in a directory.

Usage: python3 lab/registry.py pack DIR NAME:TAG PROGRAM    make an image with one program in it
       python3 lab/registry.py serve DIR PORT
"""

import gzip
import hashlib
import io
import json
import sys
import tarfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


def keep(root: Path, data: bytes) -> str:
    """Writes a blob under its digest, and returns that."""
    digest = "sha256:" + hashlib.sha256(data).hexdigest()
    root.mkdir(parents=True, exist_ok=True)
    (root / digest).write_bytes(data)
    return digest


def pack(root: Path, image: str, program: Path) -> str:
    """One layer with one file. A static program needs nothing else."""
    layer = io.BytesIO()
    with tarfile.open(fileobj=layer, mode="w") as tar:
        entry = tarfile.TarInfo(program.name)
        entry.size, entry.mode = program.stat().st_size, 0o755
        with program.open("rb") as file:
            tar.addfile(entry, file)
    plain = layer.getvalue()
    zipped = gzip.compress(plain, 1, mtime=0)
    config = json.dumps({
        "config": {"Cmd": ["/" + program.name]},
        "rootfs": {"diff_ids": ["sha256:" + hashlib.sha256(plain).hexdigest()]},
    }).encode()
    manifest = json.dumps({
        "config": {"digest": keep(root, config), "size": len(config)},
        "layers": [{
            "mediaType": "application/vnd.oci.image.layer.v1.tar+gzip",
            "digest": keep(root, zipped),
            "size": len(zipped),
        }],
    }).encode()
    digest = keep(root, manifest)
    tag = root / image.replace(":", "@")
    tag.with_suffix(".new").write_text(digest)
    tag.with_suffix(".new").rename(tag)
    return digest


def serve(root: Path, port: int) -> ThreadingHTTPServer:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_GET(self) -> None:  # /v2/NAME/manifests/TAG, or .../blobs/DIGEST
            name, _, which = self.path.removeprefix("/v2/").split("/", 2)
            if not which.startswith("sha256:"):
                tag = root / f"{name}@{which}"
                which = tag.read_text() if tag.exists() else "nothing"
            blob = root / which
            body = blob.read_bytes() if blob.exists() else b"{}"
            self.send_response(200 if blob.exists() else 404)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_: object) -> None:
            pass

    return ThreadingHTTPServer(("127.0.0.1", port), Handler)


if __name__ == "__main__":
    match sys.argv[1:]:
        case ["pack", root, image, program]:
            print(pack(Path(root), image, Path(program)))
        case ["serve", root, port]:
            serve(Path(root), int(port)).serve_forever()
        case _:
            sys.exit(__doc__)
~~~

~~~bash
CGO_ENABLED=0 go -C web build -ldflags '-s -w -X main.version=v1' -o ../bin/v1/web .
python3 lab/registry.py pack images web:v1 bin/v1/web
~~~

~~~text
sha256:787aed02496f7374cdef54b3052e6d78b4a882ccc43c8fb7594c7804842081a0
~~~

<!-- run: CGO_ENABLED=0 go -C web build -ldflags '-s -w -X main.version=v1' -o ../bin/v1/web . && python3 -B lab/registry.py pack images web:v1 bin/v1/web -->

### Step 3: Look after one replica

<!-- file: agent/Cargo.toml -->
~~~toml
[package]
name = "agent"
version = "0.1.0"
edition = "2024"
rust-version = "1.89"

# Takes the place of rb in the tests.
[[bin]]
name = "stand-in"
path = "tests/common/stand-in.rs"

[[bin]]
name = "agent"
path = "src/main.rs"

[dependencies]
libc = "0.2"
serde = { version = "1", features = ["derive"] }
serde_json = "1"
ureq = { version = "3.6", default-features = false }
~~~

<!-- file: agent/src/lib.rs -->
~~~rust
//! Runs containers on one node, and keeps them running.

pub mod node;
pub mod replica;
~~~

<!-- file: agent/src/replica.rs -->
~~~rust
//! One container that should be running, and the thread that sees to it.

use std::fs::{self, File};
use std::io;
use std::net::SocketAddr;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::node::Place;

/// How long a new container has until its first good answer.
const START_LIMIT: Duration = Duration::from_secs(20);
/// How often we ask it how it is: first, and once it has answered.
const PROBE: [Duration; 2] = [Duration::from_millis(50), Duration::from_millis(250)];
/// After this many bad answers in a row, it's started again.
const MISSES: u32 = 3;
/// The pause before it's started again doubles each time, from the first to the last of these.
const PAUSE: [Duration; 2] = [Duration::from_millis(200), Duration::from_secs(10)];
/// If it ran for this long, the next pause is a short one again.
const STEADY: Duration = Duration::from_secs(10);

/// What should run. An `id` is never used for a second replica.
#[derive(Clone, Debug, Deserialize)]
pub struct Wanted {
    pub id: String,
    pub image: String,
    /// Where it listens, in the container. It has to answer `GET /healthz` there.
    pub port: u16,
    /// Thousandths of a processor.
    pub cpu: u32,
    /// Megabytes.
    pub memory: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Starting,
    Ready,
    /// It ended, and will be started again after a pause.
    Waiting,
    Stopping,
}

/// How a replica is. Until it's gone, there is one, and it says what the replica takes up.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Report {
    pub id: String,
    pub state: State,
    pub address: Option<SocketAddr>,
    pub restarts: u32,
    /// Why it ended the last time.
    pub why: String,
    pub cpu: u32,
    pub memory: u64,
}

pub struct Replica {
    report: Arc<Mutex<Report>>,
    /// Dropping it asks the thread to stop the container.
    stop: Option<Sender<()>>,
    thread: JoinHandle<()>,
}

impl Replica {
    pub fn start(wanted: Wanted, place: Arc<Place>) -> Replica {
        let report = Arc::new(Mutex::new(Report {
            id: wanted.id.clone(),
            state: State::Starting,
            address: None,
            restarts: 0,
            why: String::new(),
            cpu: wanted.cpu,
            memory: wanted.memory,
        }));
        let (stop, asked) = channel();
        let keeper = Keeper {
            wanted,
            place,
            report: report.clone(),
            asked,
        };
        Replica {
            report,
            stop: Some(stop),
            thread: thread::spawn(move || keeper.keep()),
        }
    }

    pub fn report(&self) -> Report {
        self.report.lock().unwrap().clone()
    }

    /// Asks, and doesn't wait. The container may have requests to finish.
    pub fn stop(&mut self) {
        self.stop = None;
    }

    pub fn is_gone(&self) -> bool {
        self.thread.is_finished()
    }
}

struct Keeper {
    wanted: Wanted,
    place: Arc<Place>,
    report: Arc<Mutex<Report>>,
    asked: Receiver<()>,
}

impl Keeper {
    /// Starts it again and again, until somebody asks us to stop.
    fn keep(self) {
        let [mut pause, longest] = PAUSE;
        loop {
            let start = Instant::now();
            let Some(why) = self.run_once().unwrap_or_else(|e| Some(e.to_string())) else {
                return;
            };
            if start.elapsed() > STEADY {
                pause = PAUSE[0];
            }
            self.say(|report| {
                report.state = State::Waiting;
                report.address = None;
                report.restarts += 1;
                report.why = why;
            });
            if self.asked_within(pause) {
                return;
            }
            pause = (pause * 2).min(longest);
        }
    }

    /// Returns why it ended, or `None` if we were asked to end it.
    fn run_once(&self) -> io::Result<Option<String>> {
        let address = self.place.new_address();
        let log = self.place.log(&self.wanted.id);
        let _ = fs::rename(&log, log.with_extension("before")); // the last run's may say why
        let mut rb = Rb(self.command(address, File::create(&log)?).spawn()?);
        self.say(|report| {
            report.state = State::Starting;
            report.address = Some(address);
        });
        let ask = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_millis(500)))
            .build()
            .new_agent();
        let url = format!("http://{address}/healthz");
        let (start, mut ready, mut misses) = (Instant::now(), false, 0);
        loop {
            if let Some(status) = rb.0.try_wait()? {
                return Ok(Some(explain(status, &log)));
            }
            if ask.get(&url).call().is_ok() {
                misses = 0;
                if !ready {
                    ready = true;
                    self.say(|report| report.state = State::Ready);
                }
            } else {
                misses += 1;
            }
            if ready && misses == MISSES {
                return Ok(Some(format!("no good answer {MISSES} times in a row")));
            } else if !ready && start.elapsed() > START_LIMIT {
                return Ok(Some(format!("no good answer in {START_LIMIT:?}")));
            }
            if self.asked_within(PROBE[ready as usize]) {
                self.say(|report| report.state = State::Stopping);
                rb.stop()?;
                return Ok(None);
            }
        }
    }

    fn command(&self, address: SocketAddr, log: File) -> Command {
        let Wanted {
            image,
            port,
            cpu,
            memory,
            ..
        } = &self.wanted;
        let mut command = Command::new(&self.place.rb);
        command
            .arg("run")
            .args(["--weight", &(cpu / 10).clamp(1, 10_000).to_string()])
            .args(["--memory", &format!("{memory}M")])
            .args(["--pids", "256"])
            .args(["--publish", &format!("{address}:{port}")])
            .arg(image)
            .envs(self.place.cgroup.iter().map(|path| ("RB_CGROUP", path)))
            .env("RB_STORE", self.place.data.join("store"))
            .stdin(Stdio::null())
            .stderr(log.try_clone().expect("a second handle for the log"))
            .stdout(log)
            .process_group(0); // Ctrl-C is for us, and not for the containers
        let us = std::process::id();
        // SAFETY: two system calls that take and return numbers.
        unsafe {
            command.pre_exec(move || {
                // If we die, nobody looks after rb. So it goes too, and its container with it.
                libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL);
                match libc::getppid() as u32 == us {
                    true => Ok(()),
                    false => Err(io::Error::other("the agent is gone")),
                }
            })
        };
        command
    }

    fn say(&self, change: impl FnOnce(&mut Report)) {
        change(&mut self.report.lock().unwrap());
    }

    /// Waits that long, unless we're asked to stop.
    fn asked_within(&self, time: Duration) -> bool {
        self.asked.recv_timeout(time) != Err(RecvTimeoutError::Timeout)
    }
}

/// A running rb. However we let go of it, it doesn't stay behind.
struct Rb(Child);

impl Rb {
    /// Asks the program to end. rb passes that on, and kills it after 10 seconds.
    fn stop(&mut self) -> io::Result<ExitStatus> {
        // SAFETY: only numbers. We haven't waited for it, so the ID is still its own.
        unsafe { libc::kill(self.0.id() as i32, libc::SIGTERM) };
        self.0.wait()
    }
}

impl Drop for Rb {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// The last thing it said is often the reason.
fn explain(status: ExitStatus, log: &std::path::Path) -> String {
    let log = fs::read(log).unwrap_or_default();
    let log = String::from_utf8_lossy(&log);
    let last = log.lines().rfind(|line| !line.is_empty()).unwrap_or("");
    match (status.code(), status.signal()) {
        (Some(code), _) => format!("exit code {code}: {last}"),
        (_, signal) => format!("signal {}", signal.unwrap_or(0)),
    }
}
~~~

- **Ready means that it answers.** A running process says little. It may still be loading, or be stuck on a lock. So the agent asks `/healthz`: every 50 ms until the first good answer, and then four times a second.
- **One bad answer means nothing.** Three in a row do. If you restart at the first hiccup, a short overload turns into an outage: every restart moves its load to the others, until they hiccup too.
- **The pause doubles,** from 0.2 to 10 seconds. After 10 good seconds, it starts from the beginning.
- **`is_gone` isn't the same as "asked to stop".** Until the thread has seen `rb` end, the replica is still reported, with its size. In lesson 03, the scheduler will depend on that.
- **`PR_SET_PDEATHSIG`** ties `rb` to the agent. If the agent dies, nobody would look after its containers any more. So they die too. That's our choice, and not the only one. Kubernetes' kubelet picks up its running containers again after a restart.
- **A new port for every start.** The old one may still be in use for a moment. Outside a node, nobody guesses addresses: the agent reports them.

### Step 4: Make it a node

<!-- file: agent/src/node.rs -->
~~~rust
//! A node: a part of this machine with its own size, address and store.

use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU16, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use crate::replica::{Replica, Report, Wanted};

/// What every replica on a node has in common.
pub struct Place {
    pub rb: PathBuf,
    pub address: IpAddr,
    pub data: PathBuf,
    /// `None` means no limits. Only the tests do that.
    pub cgroup: Option<PathBuf>,
    ports: AtomicU16,
}

impl Place {
    pub fn new(rb: &Path, address: IpAddr, data: &Path, cgroup: Option<PathBuf>) -> Place {
        Place {
            rb: rb.into(),
            address,
            data: data.into(),
            cgroup,
            ports: AtomicU16::new(0),
        }
    }

    /// If another program has the port, rb says so and ends, and the next try gets another one.
    pub fn new_address(&self) -> SocketAddr {
        let next = self.ports.fetch_add(1, Ordering::Relaxed);
        SocketAddr::new(self.address, 20_000 + next % 10_000)
    }

    pub fn log(&self, id: &str) -> PathBuf {
        self.data.join("logs").join(id)
    }
}

pub struct Node {
    place: Arc<Place>,
    replicas: BTreeMap<String, Replica>,
    /// Two agents with one name would both start everything.
    _only_us: File,
}

impl Node {
    pub fn new(place: Place) -> io::Result<Node> {
        fs::create_dir_all(place.data.join("logs"))?;
        let lock = File::create(place.data.join("lock"))?;
        lock.try_lock()
            .map_err(|_| io::Error::other(format!("{} is in use", place.data.display())))?;
        Ok(Node {
            place: Arc::new(place),
            replicas: BTreeMap::new(),
            _only_us: lock,
        })
    }

    /// Starts what's missing, and stops what isn't on the list. Call it as often as you like.
    pub fn apply(&mut self, wanted: &[Wanted]) {
        for (id, replica) in &mut self.replicas {
            if wanted.iter().all(|w| w.id != *id) {
                replica.stop();
            }
        }
        self.replicas.retain(|_, replica| !replica.is_gone());
        for w in wanted {
            self.replicas
                .entry(w.id.clone())
                .or_insert_with(|| Replica::start(w.clone(), self.place.clone()));
        }
    }

    pub fn reports(&self) -> Vec<Report> {
        self.replicas.values().map(Replica::report).collect()
    }
}

/// Makes a cgroup of the node's size, and moves us into it. Whatever we start is in there too.
pub fn fence(parent: &Path, name: &str, cpu: u32, memory: u64) -> io::Result<PathBuf> {
    let node = parent.join(name);
    remove_group(&node)?;
    fs::create_dir_all(node.join("us"))?;
    fs::write(node.join("us/cgroup.procs"), "0")?;
    fs::write(node.join("cpu.max"), format!("{} 100000", cpu * 100))?;
    fs::write(node.join("memory.max"), memory.to_string())?;
    fs::write(node.join("memory.swap.max"), "0")?;
    fs::write(node.join("cgroup.subtree_control"), "+cpu +memory +pids")?;
    Ok(node)
}

/// Removes what the last agent of this node has left. Using it again would be a mistake: Linux
/// remembers that a group was killed. What's started from it straight into a new group, as rb
/// does with containers, is then killed at once.
fn remove_group(node: &Path) -> io::Result<()> {
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        for entry in fs::read_dir(node).into_iter().flatten().flatten() {
            let _ = fs::remove_dir(entry.path()); // files stay, and don't matter
        }
        match fs::remove_dir(node) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
            // The last of its processes may still be ending.
            Err(_) if Instant::now() < deadline => thread::sleep(Duration::from_millis(10)),
            Err(e) => return Err(io::Error::other(format!("{}: {e}", node.display()))),
            Ok(()) => return Ok(()),
        }
    }
}
~~~

`fence` is what turns a corner of your laptop into a node. Everything the agent starts lives below one cgroup, and that group has the node's size. `lab/scope.sh` gave us the right to make it.

**`remove_group` was the most surprising bug of this capstone.** At first, `fence` used an existing group again. That worked until a node was killed with `cgroup.kill` and started again: some containers then failed with "Permission denied" inside `rb`. The cause wasn't permissions at all. On the reference's kernel (6.18), a group remembers how often it was killed. A process that `clone3` starts from such a group *directly in* another one, as `rb` does, seems to have missed a kill, and gets it at once. `rb` then wrote the ID map of a process that was already dead. The remedy is a new group for every start.

### Step 5: Test it without containers

The agent only sees that `rb` is a program with a few options. So the tests can give it another one, which misbehaves exactly as they like:

<!-- file: agent/tests/common/stand-in.rs -->
~~~rust
//! Looks like rb to the agent, and starts no container. The "image" says how it behaves.

use std::io::{Read, Write};
use std::net::TcpListener;
use std::process::exit;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, Instant};

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let image = args.last().unwrap().as_str();
    println!("this is {image}");
    if image == "crash" {
        eprintln!("something is missing");
        exit(3)
    }
    let at = args.iter().position(|a| a == "--publish").unwrap() + 1;
    let (address, _) = args[at].rsplit_once(':').unwrap(); // ADDRESS:PORT:PORT
    let listener = TcpListener::bind(address).unwrap();
    let (start, asked) = (Instant::now(), AtomicU32::new(0));
    for client in listener.incoming() {
        let mut client = client.unwrap();
        let _ = client.read(&mut [0; 1024]);
        let good = match image {
            "late" => start.elapsed() > Duration::from_millis(300),
            "hiccup" => asked.fetch_add(1, Ordering::Relaxed) % 3 == 0, // two bad ones, at most
            "stuck" => asked.fetch_add(1, Ordering::Relaxed) < 2,
            _ => true,
        };
        let status = if good { "200 OK" } else { "500 No" };
        let _ = write!(
            client,
            "HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        );
    }
}
~~~

<!-- file: agent/tests/node.rs -->
~~~rust
//! The agent's promises, with a stand-in for rb.

use std::net::{IpAddr, Ipv4Addr, TcpStream};
use std::path::Path;
use std::sync::atomic::{AtomicU8, Ordering};
use std::time::{Duration, Instant};
use std::{fs, thread};

use agent::node::{Node, Place};
use agent::replica::{Report, State, Wanted};

/// Each test gets an address of its own, as each node does.
fn place(name: &str) -> Place {
    static NEXT: AtomicU8 = AtomicU8::new(1);
    let address = Ipv4Addr::new(127, 0, 9, NEXT.fetch_add(1, Ordering::Relaxed));
    let data = Path::new(env!("CARGO_TARGET_TMPDIR")).join(name);
    let _ = fs::remove_dir_all(&data);
    let rb = Path::new(env!("CARGO_BIN_EXE_stand-in"));
    Place::new(rb, IpAddr::V4(address), &data, None)
}

fn wanted(id: &str, image: &str) -> Wanted {
    Wanted {
        id: id.into(),
        image: image.into(),
        port: 80,
        cpu: 100,
        memory: 1,
    }
}

/// Applies the list, as the agent does, until the reports are as we want them.
fn until(node: &mut Node, list: &[Wanted], what: impl Fn(&[Report]) -> bool) -> Vec<Report> {
    let start = Instant::now();
    loop {
        node.apply(list);
        let reports = node.reports();
        if what(&reports) {
            return reports;
        }
        assert!(start.elapsed() < Duration::from_secs(10), "{reports:?}");
        thread::sleep(Duration::from_millis(5));
    }
}

fn all_ready(reports: &[Report]) -> bool {
    !reports.is_empty() && reports.iter().all(|r| r.state == State::Ready)
}

#[test]
fn it_runs_what_is_on_the_list_and_nothing_else() {
    let mut node = Node::new(place("list")).unwrap();
    let both = [wanted("a", "good"), wanted("b", "good")];
    let reports = until(&mut node, &both, |r| r.len() == 2 && all_ready(r));
    let [a, b] = [0, 1].map(|i| reports[i].address.unwrap());
    assert_ne!(a, b);
    let reports = until(&mut node, &both[1..], |r| r.len() == 1);
    assert_eq!(reports[0].address, Some(b), "b was started again");
    assert!(TcpStream::connect(a).is_err(), "a still answers");
}

#[test]
fn it_is_ready_when_it_answers_and_not_before() {
    let mut node = Node::new(place("late")).unwrap();
    let start = Instant::now();
    let reports = until(&mut node, &[wanted("a", "late")], all_ready);
    assert!(start.elapsed() > Duration::from_millis(300));
    assert_eq!(reports[0].restarts, 0);
}

#[test]
fn what_ends_is_started_again_with_longer_and_longer_pauses() {
    let mut node = Node::new(place("crash")).unwrap();
    let list = [wanted("a", "crash")];
    let start = Instant::now();
    let reports = until(&mut node, &list, |r| r[0].restarts == 4);
    assert_eq!(reports[0].why, "exit code 3: something is missing");
    // 200, 400 and 800 ms.
    assert!(start.elapsed() > Duration::from_millis(1400), "no pauses");
}

#[test]
fn what_is_stuck_is_started_again() {
    let mut node = Node::new(place("stuck")).unwrap();
    let list = [wanted("a", "stuck")];
    let reports = until(&mut node, &list, |r| r[0].restarts == 1);
    assert_eq!(reports[0].why, "no good answer 3 times in a row");
    until(&mut node, &list, all_ready);
}

#[test]
fn a_hiccup_is_no_reason() {
    let mut node = Node::new(place("hiccup")).unwrap();
    let list = [wanted("a", "hiccup")];
    until(&mut node, &list, all_ready);
    thread::sleep(Duration::from_millis(1500));
    assert_eq!(node.reports()[0].restarts, 0);
}

#[test]
fn it_is_reported_until_it_is_gone() {
    let mut node = Node::new(place("gone")).unwrap();
    let list = [wanted("a", "good")];
    let reports = until(&mut node, &list, all_ready);
    node.apply(&[]);
    let last = node.reports();
    assert_eq!(last.len(), 1, "forgotten while it was still there");
    assert_eq!((last[0].cpu, last[0].memory), (100, 1));
    until(&mut node, &[], |r| r.is_empty());
    assert!(TcpStream::connect(reports[0].address.unwrap()).is_err());
}

#[test]
fn there_is_one_agent_for_each_node() {
    let _first = Node::new(place("twice")).unwrap();
    let data = Path::new(env!("CARGO_TARGET_TMPDIR")).join("twice");
    let again = Place::new(Path::new("rb"), Ipv4Addr::LOCALHOST.into(), &data, None);
    let e = Node::new(again).err().expect("two agents share a node");
    assert!(e.to_string().ends_with("is in use"), "{e}");
}
~~~

And the program itself. For now, the list is a file:

<!-- file: agent/src/main.rs -->
~~~rust
//! agent: one for each node.

use std::collections::HashMap;
use std::io;
use std::path::Path;
use std::process::exit;
use std::thread;
use std::time::Duration;
use std::{env, fs};

use agent::node::{Node, Place, fence};
use agent::replica::Wanted;

const EVERY: Duration = Duration::from_millis(200);

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    let options: HashMap<&str, &str> = args
        .chunks(2)
        .filter_map(|pair| Some((pair[0].strip_prefix("--")?, pair.get(1)?.as_str())))
        .collect();
    if let Err(e) = run(&options) {
        eprintln!("agent: {e}");
        exit(1)
    }
}

fn run(options: &HashMap<&str, &str>) -> io::Result<()> {
    let get = |name: &str| {
        let missing = || io::Error::other(format!("--{name} is missing"));
        options.get(name).copied().ok_or_else(missing)
    };
    let wrong = |e: std::num::ParseIntError| io::Error::other(e);
    let name = get("name")?;
    let cpu: u32 = get("cpu")?.parse().map_err(wrong)?; // thousandths of a processor
    let memory: u64 = get("memory")?.parse().map_err(wrong)?; // megabytes
    let address = get("address")?.parse().map_err(io::Error::other)?;
    let parent = env::var("RB_CGROUP").map_err(|_| io::Error::other("use lab/scope.sh"))?;
    let group = fence(Path::new(&parent), name, cpu, memory << 20)?;
    let data = Path::new(get("data")?);
    let mut node = Node::new(Place::new(get("rb")?.as_ref(), address, data, Some(group)))?;

    let mut said = vec![];
    loop {
        // A list that we can't read is no reason to stop anything.
        match read(get("list")?) {
            Ok(wanted) => node.apply(&wanted),
            Err(e) => eprintln!("agent: {e}"),
        }
        let reports = node.reports();
        for r in reports.iter().filter(|r| !said.contains(*r)) {
            let address = r.address.map_or("-".into(), |a| a.to_string());
            println!(
                "{} {:?} {address} restarts: {} {}",
                r.id, r.state, r.restarts, r.why
            );
        }
        said = reports;
        thread::sleep(EVERY);
    }
}

fn read(list: &str) -> io::Result<Vec<Wanted>> {
    Ok(serde_json::from_slice(&fs::read(list)?)?)
}
~~~

~~~bash
cargo test --manifest-path agent/Cargo.toml
~~~

All seven pass in under two seconds.

<!-- run: cargo test --quiet --manifest-path agent/Cargo.toml && cargo clippy --quiet --manifest-path agent/Cargo.toml --all-targets -- -D warnings && cargo fmt --check --manifest-path agent/Cargo.toml -->

### Step 6: Run it

You need two terminals. In the first one, start a registry and a node:

~~~bash
for crate in runbox agent; do cargo build --release --manifest-path $crate/Cargo.toml; done
python3 lab/registry.py serve images 5001 &
cat > list.json <<'END'
[{"id": "web-1", "image": "127.0.0.1:5001/web:v1", "port": 8080, "cpu": 100, "memory": 64},
 {"id": "web-2", "image": "127.0.0.1:5001/web:v1", "port": 8080, "cpu": 100, "memory": 64}]
END
lab/scope.sh taskset -c 0 agent/target/release/agent --name a --cpu 1000 --memory 512 \
    --address 127.0.1.1 --data nodes/a --rb runbox/target/release/rb --list list.json
~~~

`taskset -c 0` puts the node on processor 0, with everything it starts. `fence` limits it to 1,000 thousandths of processor time, but on a machine with 16 processors that's a *quota*: 16 threads could use it up in a sixteenth of the time, and then everybody on the node waits. Weights only count between programs that want the **same** processor at the same time. A node with one processor has to sit on one. The reference learned that in lesson 07, when a measurement made no sense.

In the second one, ask both replicas who they are, then make each of them fail in its own way. Take the addresses from what the agent prints:

~~~bash
curl 127.0.1.1:20000; curl 127.0.1.1:20001
curl 127.0.1.1:20000/crash
curl '127.0.1.1:20001/eat?n=80'     # it may have 64 MB
curl 127.0.1.1:20002/stick          # from now on, /healthz says no
~~~

~~~text
$ curl 127.0.1.1:20000
v1 RS7KH
$ curl 127.0.1.1:20001
v1 BHV5R
~~~

Then take `web-1` off the list with your editor. This is what the agent said about all of it:

~~~text
web-1 Starting - restarts: 0 
web-2 Starting - restarts: 0 
web-1 Starting 127.0.1.1:20000 restarts: 0 
web-2 Starting 127.0.1.1:20001 restarts: 0 
web-1 Ready 127.0.1.1:20000 restarts: 0 
web-2 Ready 127.0.1.1:20001 restarts: 0 
web-1 Waiting - restarts: 1 exit code 1: crashed, as you asked
web-1 Ready 127.0.1.1:20002 restarts: 1 exit code 1: crashed, as you asked
web-2 Waiting - restarts: 1 exit code 137: rb: killed: it needed more than its 64 MB of memory
web-2 Ready 127.0.1.1:20003 restarts: 1 exit code 137: rb: killed: it needed more than its 64 MB of memory
web-1 Waiting - restarts: 2 no good answer 3 times in a row
web-1 Ready 127.0.1.1:20004 restarts: 2 no good answer 3 times in a row
~~~

Three different failures, three reasons, and each replica is ready again within a second. 137 is 128 + 9: something killed it. `rb` says what, because you taught it to read `oom_kill` in Cloud 05.

Now kill the agent without giving it a chance to tidy up, and look for survivors:

~~~bash
pkill -9 -x agent; sleep 0.5; pgrep -a -x 'rb|web|slirp4netns' || echo nobody
~~~

~~~text
nobody
~~~

## Break it

Set the first pause to nothing, `Duration::ZERO`, and run the tests again:

~~~text
no pauses
note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace
~~~

Twice nothing is nothing, so the pause never grows. Without the test you'd notice this only on a bad day: a service that can't start, on every node at once, asking the registry and the database again as fast as the processor allows. The pause protects everything *around* the broken program.

Put the 200 ms back.

## Check it

- `cargo test --manifest-path agent/Cargo.toml` passes seven tests.
- The agent brought back a replica that crashed, one that ate too much and one that hung, and said why each time.
- After `kill -9` of the agent, no `rb`, `web` or `slirp4netns` is left.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `use lab/scope.sh` | The agent needs a part of the cgroup tree. Start it through the script |
| `nodes/a is in use` | An agent for this node is still running. `pgrep -a -x agent` |
| `exit code 125: … Address already in use` | Something else has that port. The next try gets another one, so just wait |
| `exit code 125`, again and again | `rb` couldn't start the container. `nodes/a/logs/web-1.before` has its last words |
| `agent: Permission denied` right at the start | Another agent, or a container of yours, still sits in the node's group. `cat $RB_CGROUP/a/*/cgroup.procs` |

Next: [Decide where it goes](02-decide-where-it-goes.md).
