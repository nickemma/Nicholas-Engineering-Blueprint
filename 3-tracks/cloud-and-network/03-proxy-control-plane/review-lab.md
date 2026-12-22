# Review lab: a control-plane stream that passes its tests

> Module: The proxy's control plane · Time: ~5 h · Builds on: lessons 01 and 02, [Core 05 lesson 09](../../../2-core/05-rust-for-systems/lessons/09-use-tokio-and-pin.md) · **Required:** the module isn't done until this lab's gate passes

<!-- continue: . -->

## The situation

A teammate has opened a pull request against your edge proxy. Some customers need their traffic pinned to one origin while others move, so the control plane will keep a table of tenants and send it to the proxy. The code is tidy, it follows the patterns of `admin.rs`, it has four tests, and `cargo test` passes. So does the module's gate.

Your job is to decide whether it can merge. Passing tests tell you the code does what its author thought of. A review asks what happens in the cases they didn't think of: a bad table, an old one arriving late, a table arriving while requests are in flight, a control plane sending faster than the proxy can keep up. Code is cheap now, from a teammate or from an AI assistant. Judging it is the work that's left.

You'll work in this order, and the order matters:

1. Apply the pull request to your own code and check that its tests pass.
2. **Review it.** Read the diff, run it, reproduce every problem you suspect, and write `REVIEW.md`.
3. Run the lab's gate. It measures what the pull request does under load and under bad input. Compare what it found with what you found.
4. Fix the code until the gate passes.
5. Compare your review with a worked one.

Read [How to review a change](../../../review-labs/README.md) first. It explains blocking findings versus nits, why each finding needs a reproduction, and the format the gate checks.

**Don't read the lab's gate, its code or [its page](gate/review-lab.md), before you've written your review.** Each check is named after the problem it looks for, so reading them first gives the answers away.

## The pull request

> **#31 Route each tenant to its origin**
>
> Some tenants must stay on one origin while others move, for data residency and for staged migrations. This adds routes of the form `/t/<tenant>/...`. Each tenant is assigned origin slot 0 or 1, and a tenant the proxy doesn't know gets `404 no route`, as an unknown path does today.
>
> - The control plane keeps one connection open to a second private socket, `tenants.sock`, next to `admin.sock` and in the same directory. Whenever the table changes, it sends the whole table as one JSON line: a generation and every tenant's route.
> - Each update replaces the whole table, so there's nothing to reconcile. The latest table is the truth.
> - A table with an invalid route (an origin other than 0 or 1, or a name that isn't lowercase letters, digits and dashes) is rejected and logged.
> - One task applies the updates, in order. The stream hands each one over and reads the next straight away, so a large table never holds up the control plane. An update can be up to 8 MiB, about 100,000 tenants.
> - `admin.rs`: the socket setup moves into `bind_private`, so both sockets share it. No change in behaviour.
>
> **Testing:** unit tests for applying a table, replacing it, rejecting invalid routes, and a stream of three updates applied in order. `cargo clippy` and `cargo test` are clean, and the module's gate passes.

The diff, against the workspace lessons 01–08 leave you with:

<!-- file: pr-31.patch -->
~~~diff
diff --git a/src/admin.rs b/src/admin.rs
index bc77654..a29906f 100644
--- a/src/admin.rs
+++ b/src/admin.rs
@@ -85,6 +85,15 @@ struct Ack {
 }
 
 pub async fn serve(path: &Path, routes: Routes) -> io::Result<()> {
+    let listener = bind_private(path)?;
+    loop {
+        let (stream, _) = listener.accept().await?;
+        let _ = timeout(Duration::from_secs(1), exchange(stream, &routes)).await;
+    }
+}
+
+/// Listen on `path`, in a directory only this account can use.
+pub(crate) fn bind_private(path: &Path) -> io::Result<UnixListener> {
     use std::os::unix::fs::PermissionsExt;
     let parent = path
         .parent()
@@ -95,10 +104,7 @@ pub async fn serve(path: &Path, routes: Routes) -> io::Result<()> {
     remove_stale_socket(path)?;
     let listener = UnixListener::bind(path)?;
     std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
-    loop {
-        let (stream, _) = listener.accept().await?;
-        let _ = timeout(Duration::from_secs(1), exchange(stream, &routes)).await;
-    }
+    Ok(listener)
 }
 
 /// A crashed proxy leaves its socket file behind, and bind fails on it. A live
diff --git a/src/http.rs b/src/http.rs
index e8a61f0..47ab149 100644
--- a/src/http.rs
+++ b/src/http.rs
@@ -6,6 +6,7 @@ use std::time::{Duration, Instant};
 
 use crate::admin::Routes;
 use crate::breaker::Breaker;
+use crate::tenants::Tenants;
 
 use http_body_util::{BodyExt, Full, LengthLimitError, Limited};
 use hyper::body::{Bytes, Incoming};
@@ -43,16 +44,18 @@ struct Proxy {
     client: Client<HttpConnector, Full<Bytes>>,
     origins: [Origin; 2],
     routes: Routes,
+    tenants: Tenants,
 }
 
 pub async fn serve(listener: TcpListener, origins: [SocketAddr; 2]) -> io::Result<()> {
-    serve_managed(listener, origins, Routes::default()).await
+    serve_managed(listener, origins, Routes::default(), Tenants::default()).await
 }
 
 pub async fn serve_managed(
     listener: TcpListener,
     origins: [SocketAddr; 2],
     routes: Routes,
+    tenants: Tenants,
 ) -> io::Result<()> {
     if origins[0] == origins[1] {
         return Err(io::Error::new(
@@ -73,6 +76,7 @@ pub async fn serve_managed(
         client,
         origins: origins.map(Origin::new),
         routes,
+        tenants,
     });
     let slots = Arc::new(Semaphore::new(256));
     loop {
@@ -111,9 +115,17 @@ impl Proxy {
             return reply(StatusCode::BAD_REQUEST, "unsupported request target");
         }
 
-        let origin = match parts.uri.path().split('/').nth(1) {
+        let mut segments = parts.uri.path().split('/');
+        let origin = match segments.nth(1) {
             Some("a") => &self.origins[self.routes.origin_for(0)],
             Some("b") => &self.origins[self.routes.origin_for(1)],
+            Some("t") => match segments
+                .next()
+                .and_then(|tenant| self.tenants.origin_for(tenant))
+            {
+                Some(slot) => &self.origins[slot],
+                None => return reply(StatusCode::NOT_FOUND, "no route"),
+            },
             _ => return reply(StatusCode::NOT_FOUND, "no route"),
         };
         let target = parts
diff --git a/src/lib.rs b/src/lib.rs
index 52b6040..02b6b78 100644
--- a/src/lib.rs
+++ b/src/lib.rs
@@ -3,3 +3,4 @@ pub mod admin;
 mod breaker;
 pub mod http;
 pub mod tcp;
+pub mod tenants;
diff --git a/src/main.rs b/src/main.rs
index 577b0a3..0fd5d87 100644
--- a/src/main.rs
+++ b/src/main.rs
@@ -23,10 +23,14 @@ async fn main() -> Result<(), Box<dyn std::error::Error>> {
             let listener = TcpListener::bind(listen).await?;
             let origins = [first.parse()?, second.parse()?];
             let routes = switchyard_edge::admin::Routes::default();
+            let tenants = switchyard_edge::tenants::Tenants::default();
+            // The tenant stream listens next to the admin socket, in the same private directory.
+            let tenant_socket = Path::new(socket).with_file_name("tenants.sock");
             println!("listening {}", listener.local_addr()?);
             tokio::try_join!(
                 switchyard_edge::admin::serve(Path::new(socket), routes.clone()),
-                switchyard_edge::http::serve_managed(listener, origins, routes)
+                switchyard_edge::tenants::serve(&tenant_socket, tenants.clone()),
+                switchyard_edge::http::serve_managed(listener, origins, routes, tenants)
             )?;
         }
         _ => {
diff --git a/src/tenants.rs b/src/tenants.rs
new file mode 100644
index 0000000..9ff6a10
--- /dev/null
+++ b/src/tenants.rs
@@ -0,0 +1,202 @@
+//! Per-tenant routes. A request for `/t/<tenant>/...` goes to the origin slot
+//! that tenant is assigned to. The control plane keeps one stream open on a
+//! private Unix socket and sends the whole table as one JSON line whenever it
+//! changes. One task applies the updates in order, so a large table never
+//! holds up the stream.
+
+use std::collections::HashMap;
+use std::io;
+use std::path::Path;
+use std::sync::{Arc, RwLock};
+
+use serde::Deserialize;
+use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
+use tokio::sync::mpsc;
+
+/// The largest update the stream accepts, enough for about 100,000 tenants.
+const MAX_UPDATE: usize = 8 << 20;
+
+#[derive(Deserialize)]
+#[serde(deny_unknown_fields)]
+struct Update {
+    generation: u64,
+    routes: Vec<Route>,
+}
+
+#[derive(Deserialize)]
+#[serde(deny_unknown_fields)]
+struct Route {
+    tenant: String,
+    origin: usize,
+}
+
+#[derive(Default)]
+struct Table {
+    generation: u64,
+    origins: HashMap<String, usize>,
+}
+
+#[derive(Clone, Default)]
+pub struct Tenants(Arc<RwLock<Table>>);
+
+impl Tenants {
+    pub(crate) fn origin_for(&self, tenant: &str) -> Option<usize> {
+        self.0.read().expect("tenants").origins.get(tenant).copied()
+    }
+
+    pub fn generation(&self) -> u64 {
+        self.0.read().expect("tenants").generation
+    }
+
+    /// Replace the whole table with the update in `line`.
+    fn apply(&self, line: &[u8]) -> Result<(u64, usize), String> {
+        let mut table = self.0.write().expect("tenants");
+        let update: Update = serde_json::from_slice(line).map_err(|error| error.to_string())?;
+        table.origins.clear();
+        for route in update.routes {
+            if route.origin > 1 || !valid_tenant(&route.tenant) {
+                return Err(format!(
+                    "generation {}: invalid route for tenant {:?}",
+                    update.generation, route.tenant
+                ));
+            }
+            table.origins.insert(route.tenant, route.origin);
+        }
+        table.generation = update.generation;
+        Ok((table.generation, table.origins.len()))
+    }
+}
+
+fn valid_tenant(name: &str) -> bool {
+    (1..=64).contains(&name.len())
+        && name
+            .bytes()
+            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
+}
+
+pub async fn serve(path: &Path, tenants: Tenants) -> io::Result<()> {
+    let listener = crate::admin::bind_private(path)?;
+    let (queue, mut updates) = mpsc::unbounded_channel::<Vec<u8>>();
+    tokio::spawn(async move {
+        while let Some(line) = updates.recv().await {
+            match tenants.apply(&line) {
+                Ok((generation, count)) => {
+                    eprintln!("tenants: generation {generation} applied, {count} routes")
+                }
+                Err(error) => eprintln!("tenants: rejected: {error}"),
+            }
+        }
+    });
+    loop {
+        let (stream, _) = listener.accept().await?;
+        let queue = queue.clone();
+        tokio::spawn(async move {
+            let mut reader = BufReader::new(stream);
+            loop {
+                let mut line = Vec::new();
+                match (&mut reader)
+                    .take(MAX_UPDATE as u64 + 1)
+                    .read_until(b'\n', &mut line)
+                    .await
+                {
+                    Ok(0) => return,
+                    Ok(_) if line.len() > MAX_UPDATE || line.last() != Some(&b'\n') => {
+                        eprintln!("tenants: update too large or cut short");
+                        return;
+                    }
+                    Ok(_) => {}
+                    Err(error) => {
+                        eprintln!("tenants: {error}");
+                        return;
+                    }
+                }
+                // Hand it over and read the next one straight away: the
+                // control plane shouldn't wait while a large table is applied.
+                if queue.send(line).is_err() {
+                    return;
+                }
+            }
+        });
+    }
+}
+
+#[cfg(test)]
+mod tests {
+    use super::*;
+
+    fn update(generation: u64, routes: &[(&str, usize)]) -> Vec<u8> {
+        let routes: Vec<_> = routes
+            .iter()
+            .map(|(tenant, origin)| serde_json::json!({"tenant": tenant, "origin": origin}))
+            .collect();
+        serde_json::to_vec(&serde_json::json!({"generation": generation, "routes": routes}))
+            .unwrap()
+    }
+
+    #[test]
+    fn applies_a_table() {
+        let tenants = Tenants::default();
+        let applied = tenants.apply(&update(1, &[("acme", 0), ("globex", 1)]));
+        assert_eq!(applied, Ok((1, 2)));
+        assert_eq!(tenants.origin_for("acme"), Some(0));
+        assert_eq!(tenants.origin_for("globex"), Some(1));
+        assert_eq!(tenants.origin_for("initech"), None);
+    }
+
+    #[test]
+    fn replaces_the_whole_table() {
+        let tenants = Tenants::default();
+        tenants
+            .apply(&update(1, &[("acme", 0), ("globex", 1)]))
+            .unwrap();
+        tenants.apply(&update(2, &[("acme", 1)])).unwrap();
+        assert_eq!(tenants.origin_for("acme"), Some(1));
+        assert_eq!(tenants.origin_for("globex"), None);
+        assert_eq!(tenants.generation(), 2);
+    }
+
+    #[test]
+    fn rejects_an_invalid_route() {
+        let tenants = Tenants::default();
+        assert!(tenants.apply(&update(1, &[("acme", 2)])).is_err());
+        assert!(tenants.apply(&update(1, &[("Not A Name", 0)])).is_err());
+        assert!(tenants.apply(b"{\"generation\": 1}").is_err());
+        assert_eq!(tenants.generation(), 0);
+    }
+
+    #[tokio::test]
+    async fn applies_updates_from_the_stream_in_order() {
+        use std::os::unix::fs::PermissionsExt;
+        use tokio::io::AsyncWriteExt;
+        let dir = std::env::temp_dir().join(format!("edge-tenants-{}", std::process::id()));
+        std::fs::create_dir(&dir).unwrap();
+        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
+        let path = dir.join("tenants.sock");
+        let tenants = Tenants::default();
+        let server = tokio::spawn({
+            let (path, tenants) = (path.clone(), tenants.clone());
+            async move { serve(&path, tenants).await }
+        });
+        let mut stream = loop {
+            match tokio::net::UnixStream::connect(&path).await {
+                Ok(stream) => break stream,
+                Err(_) => tokio::time::sleep(std::time::Duration::from_millis(10)).await,
+            }
+        };
+        for generation in 1..=3 {
+            let mut line = update(generation, &[("acme", generation as usize % 2)]);
+            line.push(b'\n');
+            stream.write_all(&line).await.unwrap();
+        }
+        for _ in 0..100 {
+            if tenants.generation() == 3 {
+                break;
+            }
+            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
+        }
+        assert_eq!(tenants.generation(), 3);
+        assert_eq!(tenants.origin_for("acme"), Some(1));
+        server.abort();
+        std::fs::remove_dir_all(&dir).unwrap();
+    }
+}
~~~

## Step 1: Apply it

Work in Git, so your finished module stays on `main` and your fixes show up separately from the author's code. If your workspace isn't a Git repository yet, make it one, keeping build output out of it:

<!-- run: printf 'target/\n__pycache__/\nbench/edge-bench\n' > .gitignore && git init -q -b main && git add -A && git -c user.name=Learner -c user.email=learner@example.com commit -qm "Part 03 finished" -->

~~~bash
printf 'target/\n__pycache__/\nbench/edge-bench\n' > .gitignore
git init -b main && git add -A && git commit -m "Part 03 finished"
~~~

Save the diff above as `pr-31.patch` at the top of the workspace (the code block's copy button keeps the spaces a patch needs), then check that it applies before applying it:

<!-- run: git switch -q -c pr-31 && git apply pr-31.patch && rm pr-31.patch -->

~~~bash
git switch -c pr-31
git apply --check pr-31.patch && git apply pr-31.patch && rm pr-31.patch
git status --short
~~~

~~~text
Switched to a new branch 'pr-31'
 M src/admin.rs
 M src/http.rs
 M src/lib.rs
 M src/main.rs
?? src/tenants.rs
~~~

If `git apply --check` fails, your code differs from the lessons somewhere the patch touches. Run `git apply --reject pr-31.patch`, which applies every part that fits and leaves each part that doesn't in a `.rej` file next to its target. Make those few changes by hand.

Run the checks the author ran:

<!-- run: cargo fmt --check && cargo clippy --quiet --locked --target-dir target --all-targets -- -D warnings && cargo test --quiet --locked --target-dir target tenants && cargo build --quiet --locked --target-dir target -->

~~~bash
cargo fmt --check && cargo clippy --quiet --locked --target-dir target --all-targets -- -D warnings
cargo test --quiet --locked --target-dir target tenants && cargo build --quiet --locked --target-dir target
~~~

~~~text
running 4 tests
....
test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured; 6 filtered out; finished in 0.03s
running 0 tests
test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
~~~

Green. Commit it as the author's work, so `git diff` shows your fixes separately later:

~~~bash
git add -A && git commit -m "Route each tenant to its origin (PR #31)"
~~~

## Step 2: Review it

Read the description, then every line of the diff. Note what the change promises and what it depends on. Then ask, for each new thing it creates:

- **Each lock:** what runs while it's held? Who else needs it, and how often? A `std::sync::RwLock` blocks the whole thread, not just the task.
- **Each task:** does it reach an `.await` often, or does it run long stretches of CPU work on a runtime worker? [Core 05 lesson 09](../../../2-core/05-rust-for-systems/lessons/09-use-tokio-and-pin.md) showed what that does to every other task.
- **Each queue:** what bounds it? What happens when the sender is faster than the receiver, and who finds out?
- **Each update to shared state:** if it fails halfway, what's left? If two arrive out of order, which one wins? Compare with how `admin.rs` handles the same questions.
- **Each claim in the description:** "the latest table is the truth", "a large table never holds up the control plane". Is each one true, and is it what you want?

Then **run it**. The pull request adds no sender, because the control plane's side isn't written yet, and its tests are the only client. Save this script as `tenants.py` at the top of the workspace. It starts two origins that answer with their number, sends tables, asks the proxy where tenants go, and measures latency:

<!-- file: tenants.py -->
~~~python
"""Drive the tenant stream of pull request #31 by hand.

  python3 tenants.py origins ADDR_0 ADDR_1      two origins; each answers with its number
  python3 tenants.py send SOCKET SPEC... [--conns N] [--every SECONDS]
  python3 tenants.py routes PROXY               where 1,000 sampled tenants go
  python3 tenants.py latency PROXY SECONDS      request latency at 200 requests a second

A table holds 50,000 tenants, t-00000 to t-49999. A SPEC is one table or a
range of them: GENERATION:LAYOUT or FIRST-LAST:LAYOUT. In layout "even",
tenant i goes to origin i % 2; in "odd", to the other one; "alt" picks even
or odd by the generation's parity. Add !N to give tenant N origin 7, which
doesn't exist. --conns spreads the tables over N connections at once, as
several control plane instances replaying their backlog would. --every waits
between tables on each connection.
"""

import http.client
import http.server
import socket
import statistics
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor

TENANTS = 50_000
_routes = {}


def tenant(i):
    return f"t-{i:05d}"


def origin_of(layout, i):
    return i % 2 if layout == "even" else (i + 1) % 2


def table(generation, layout, bad):
    if layout == "alt":
        layout = "even" if generation % 2 == 0 else "odd"
    key = (layout, bad)
    if key not in _routes:
        _routes[key] = ",".join(
            f'{{"tenant":"{tenant(i)}","origin":{7 if i == bad else origin_of(layout, i)}}}'
            for i in range(TENANTS)
        ).encode()
    return b'{"generation":%d,"routes":[' % generation + _routes[key] + b"]}\n"


def parse(spec):
    numbers, _, layout = spec.partition(":")
    layout, _, bad = layout.partition("!")
    first, _, last = numbers.partition("-")
    if layout not in ("even", "odd", "alt"):
        sys.exit(f"bad spec {spec!r}: the layout is even, odd or alt")
    bad = int(bad) if bad else -1
    return [(g, layout, bad) for g in range(int(first), int(last or first) + 1)]


def send(path, specs, conns, every):
    tables = [t for spec in specs for t in parse(spec)]
    for t in set((layout, bad) for _, layout, bad in tables):
        table(0, *t)  # build each layout once, before the clock starts
    began = time.monotonic()
    errors = []

    def one(share):
        try:
            with socket.socket(socket.AF_UNIX) as s:
                s.connect(path)
                for k, (g, layout, bad) in enumerate(share):
                    if k and every:
                        time.sleep(every)
                    s.sendall(table(g, layout, bad))
        except OSError as error:
            errors.append(error)

    threads = [threading.Thread(target=one, args=(tables[c::conns],)) for c in range(conns)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    if errors:
        sys.exit(f"can't send to {path}: {errors[0].strerror or errors[0]}")
    size = len(table(*tables[-1])) / (1 << 20)
    n = f"{len(tables)} tables" if len(tables) > 1 else "1 table"
    over = f" over {conns} connections" if conns > 1 else ""
    print(f"sent {n} of {size:.1f} MiB{over} in {time.monotonic() - began:.1f} s")


def get(proxy, i):
    host, port = proxy.rsplit(":", 1)
    c = http.client.HTTPConnection(host, int(port), timeout=5)
    try:
        c.request("GET", f"/t/{tenant(i)}/x")
        r = c.getresponse()
        body = r.read().decode()
        return -1 if r.status == 404 else int(body)
    finally:
        c.close()


def routes(proxy):
    counts = {}
    for k in range(1000):
        i = k * TENANTS // 1000
        got = get(proxy, i)
        if got == -1:
            name = "no route"
        else:
            name = "even" if got == origin_of("even", i) else "odd"
        counts[name] = counts.get(name, 0) + 1
    print("1000 sampled tenants: " + ", ".join(f"{n} as {name}" if name != "no route" else f"{n} with no route" for name, n in sorted(counts.items())))


def latency(proxy, seconds):
    rate = 200
    took = []

    def one(i):
        began = time.monotonic()
        try:
            get(proxy, i)
            took.append(time.monotonic() - began)
        except OSError:
            took.append(5.0)

    began = time.monotonic()
    with ThreadPoolExecutor(64) as pool:
        for n in range(int(rate * seconds)):
            time.sleep(max(0, began + n / rate - time.monotonic()))
            pool.submit(one, n * 7919 % TENANTS)
    took.sort()
    ms = lambda s: f"{s * 1000:.1f} ms"
    print(f"{len(took)} requests: p50 {ms(statistics.median(took))}, p99 {ms(took[len(took) * 99 // 100])}, max {ms(took[-1])}")


def origins(addrs):
    for n, addr in enumerate(addrs):
        host, port = addr.rsplit(":", 1)

        class Answer(http.server.BaseHTTPRequestHandler):
            number = str(n).encode()

            def do_GET(self):
                self.send_response(200)
                self.send_header("Content-Length", "1")
                self.end_headers()
                self.wfile.write(self.number)

            def log_message(self, *args):
                pass

        server = http.server.ThreadingHTTPServer((host, int(port)), Answer)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        print(f"origin {n} on {addr}", flush=True)
    threading.Event().wait()


def main(args):
    if args[:1] == ["origins"] and len(args) == 3:
        return origins(args[1:])
    if args[:1] == ["routes"] and len(args) == 2:
        return routes(args[1])
    if args[:1] == ["latency"] and len(args) == 3:
        return latency(args[1], float(args[2]))
    if args[:1] == ["send"] and len(args) >= 3:
        specs, options, rest = [], {"--conns": "1", "--every": "0"}, args[2:]
        while rest:
            if rest[0] in options and len(rest) > 1:
                options[rest[0]], rest = rest[1], rest[2:]
            else:
                specs, rest = specs + [rest[0]], rest[1:]
        return send(args[1], specs, int(options["--conns"]), float(options["--every"]))
    sys.exit(__doc__)


if __name__ == "__main__":
    main(sys.argv[1:])
~~~

It's a tool for the lab, not part of the pull request, so keep it out of your commits:

~~~bash
echo tenants.py >> .git/info/exclude
~~~

Start the origins and the proxy, with the sockets in a private directory and the proxy's log in a file:

~~~bash
mkdir -m 700 -p /tmp/edge-review
python3 tenants.py origins 127.0.0.1:7101 127.0.0.1:7102 > /dev/null &
target/debug/switchyard-edge managed 127.0.0.1:7100 127.0.0.1:7101 127.0.0.1:7102 /tmp/edge-review/admin.sock 2> /tmp/edge-review/proxy.err &
proxy=$!
S=/tmp/edge-review/tenants.sock P=127.0.0.1:7100
python3 tenants.py send $S 1:even && sleep 1 && python3 tenants.py routes $P
~~~

<!-- run: d=$(mktemp -d); chmod 700 "$d"; python3 tenants.py origins 127.0.0.1:7111 127.0.0.1:7112 > /dev/null & o=$!; target/debug/switchyard-edge managed 127.0.0.1:7110 127.0.0.1:7111 127.0.0.1:7112 "$d/admin.sock" > /dev/null 2> "$d/proxy.err" & p=$!; sleep 1; python3 tenants.py send "$d/tenants.sock" 1:even > /dev/null && sleep 1 && python3 tenants.py routes 127.0.0.1:7110 > routes.out; status=$?; kill $o $p; rm -rf "$d"; { test $status = 0 && grep -q "1000 sampled tenants: 1000 as even" routes.out; } || { cat routes.out; exit 1; }; rm routes.out -->

~~~text
sent 1 table of 1.5 MiB in 0.0 s
1000 sampled tenants: 1000 as even
~~~

A table has 50,000 tenants, `t-00000` to `t-49999`. In layout `even`, tenant *i* goes to origin *i* mod 2, and in `odd` to the other one. `routes` asks the proxy about 1,000 tenants spread across the table and says which layout each one follows. `send $S 2:odd!25000` sends generation 2 in layout `odd` with tenant 25000 given origin 7, which doesn't exist. `send $S 10-40:alt --every 0.1` sends generations 10 to 40, one every 100 ms, alternating layouts. `--conns 8` spreads the tables over eight connections at once. `python3 tenants.py` with no arguments prints the full usage.

Four ways to see inside the running proxy:

- `cat /tmp/edge-review/proxy.err` shows the proxy's own account: `tenants: generation N applied, ...` or `tenants: rejected: ...` for each update.
- `python3 tenants.py latency $P 3` sends 200 requests a second for three seconds and prints the median, the 99th percentile and the slowest. Run it once with nothing else happening, then again while tables arrive, in a second terminal or in the background.
- `grep VmRSS /proc/$proxy/status` is the proxy's resident memory, as in [Foundations 02 lesson 04](../../../1-foundations/02-how-the-machine-works/lessons/04-programs-and-processes.md). Read it before and after something, and again a few seconds later.
- `top -H -p $proxy` shows each **thread** of the proxy on its own line, with its CPU use. Tokio names its worker threads `tokio-rt-worker`. Watch it while tables arrive, and press `q` to quit. `top -H -b -w 100 -n 2 -d 1 -p $proxy` prints two one-second samples instead, for a script or a review, without cutting the names short.

When you're done, `kill $proxy %1` stops the proxy and the origins.

Write what you find in `REVIEW.md` at the top of the workspace, in the format from [How to review a change](../../../review-labs/README.md#write-each-finding-so-it-can-be-checked). The gate checks that it has at least three findings, and that each has a severity, a `file:line` from the diff, and a reproduction in a code block. It can't check that you're right. Step 5 is for that.

Write the review **before** you change any code. You'll come back to it in step 5, so commit it as written:

~~~bash
git add REVIEW.md && git commit -m "Review of PR #31"
~~~

## Step 3: Run the gate on the pull request as written

The gate builds your proxy and starts it in managed mode between two origins of its own. It sends whole tables to `tenants.sock`, asks the proxy where 1,000 sampled tenants go after each change, measures request latency, and reads the proxy's memory from `/proc`. At the end it runs the module's own gate, because a fix mustn't break what you built. The whole run takes about two minutes.

~~~bash
bash "$BLUEPRINT_ROOT/3-tracks/cloud-and-network/03-proxy-control-plane/gate/review-lab.sh" "$PWD"
~~~

On the pull request as written, the review lab's own checks print:

~~~text
FAIL  REVIEW.md: write your review in REVIEW.md at the top of your module, before you fix anything
PASS  cargo fmt and cargo clippy are clean
PASS  cargo test
PASS  a table of 50000 tenants is applied, and the proxy routes each sampled tenant as it says
FAIL  a table with one bad route is rejected, and the last good table keeps serving
      the proxy logged "tenants: rejected: generation 2: invalid route for tenant \"t-25000\""
      then: 0 of 1000 sampled tenants routed as expected, 500 to the other origin, 500 with no route
      tenants t-00000 to t-49950 aren't routed as the last good table says
FAIL  a table older than the one serving is refused
      generation 3 serving, then generation 2 arrived; the proxy logged "tenants: generation 2 applied, 50000 routes"
      then: 0 of 1000 sampled tenants routed as expected, 1000 to the other origin, 0 with no route
FAIL  requests don't wait while a table is applied
      p99 1.4 ms with no reloads; 78.9 ms while a 50000-tenant table arrived every 100 ms (600 requests each, at 200 a second)
FAIL  memory stays bounded while the control plane flaps
      8 connections sent 12 tables of about 1.5 MiB each in 0.4 s: resident memory went from 22 MiB to 174 MiB
PASS  after the control plane settles, its last table is the one serving
~~~

<!-- run: bash "$BLUEPRINT_ROOT/3-tracks/cloud-and-network/03-proxy-control-plane/gate/review-lab.sh" "$PWD" > review-gate.out 2>&1; status=$?; { test $status = 1 && test "$(grep -c '^FAIL  ' review-gate.out)" = 5 && grep -q '^FAIL  REVIEW.md' review-gate.out && grep -q '^FAIL  a table with one bad route' review-gate.out && grep -q '^FAIL  a table older than' review-gate.out && grep -q "^FAIL  requests don't wait" review-gate.out && grep -q '^FAIL  memory stays bounded' review-gate.out && grep -q '^proxy control plane gate passed' review-gate.out; } || { cat review-gate.out; exit 1; }; rm review-gate.out -->

After those come the module's gate, which passes on this code, and then `review lab failed`. The pull request breaks nothing the module's gate measures.

[The gate's page](gate/review-lab.md) says what each check does. Put the gate's failures next to your review. For each failure, did you have a finding, with a reproduction? For each of your findings, does the gate measure it? A finding the gate doesn't measure isn't wrong. The gate checks a few measurable things, and a review covers more.

## Step 4: Fix it

What fixed means here:

- **A rejected table changes nothing.** The table that was serving keeps serving, in full.
- **An old table is refused.** A table whose generation isn't greater than the one serving is rejected, as `admin.rs` rejects a stale snapshot.
- **Requests don't wait for a table to be applied.** With a 50,000-tenant table arriving every 100 ms, the 99th percentile stays within 25 ms of what it is with no updates.
- **Memory stays bounded,** however fast and on however many connections the control plane sends. When the proxy falls behind, the control plane waits.
- **Keep the log lines.** The gate reads `tenants: generation N applied` and `tenants: rejected: ... generation N ...` from the proxy's standard error, as you did in step 2.
- **The tests would have caught it.** For each blocking finding, add a test to `src/tenants.rs` that fails on the pull request and passes on your fix. Check it by running the test against the author's commit: `git stash`, `cargo test tenants`, `git stash pop`.

Then run the gate again. A pass looks like:

~~~text
PASS  REVIEW.md: 6 findings (5 blocking, 1 nit), each with a location and a reproduction
PASS  cargo fmt and cargo clippy are clean
PASS  cargo test
PASS  a table of 50000 tenants is applied, and the proxy routes each sampled tenant as it says
PASS  a table with one bad route is rejected (rejected: generation 2: invalid route for tenant "t-25000"), and the last good table keeps serving
PASS  a table older than the one serving is refused (rejected: generation 2: stale, generation 3 is serving)
PASS  requests don't wait while a table is applied: p99 2.1 ms with no reloads, 2.0 ms with a 50000-tenant table every 100 ms
PASS  memory stays bounded while the control plane flaps: 8 connections sent 12 tables of about 1.5 MiB each in 8.4 s; resident memory 39 MiB at most, 19 MiB before
PASS  after the control plane settles, its last table is the one serving
~~~

That's followed by the module's gate, which must pass too:

~~~text
--- SKIP: TestOpenBao (0.00s)
PASS
ok  	switchyard/edge/control	1.238s
proxy control plane gate passed
review lab passed
~~~

`git diff main` now shows the pull request with your fixes. Commit them on the branch. Your `REVIEW.md` stays as you wrote it in step 2.

### If it goes wrong

| Symptom | Likely cause | What to check |
|---|---|---|
| `requests don't wait` still fails, by a wide margin, though the lock is now held only to swap the table | The parse is outside the lock, but still on a runtime worker | `top -H -p $proxy` while tables arrive. Which thread is busy? Where does `apply` run? |
| `memory stays bounded` fails with a bounded channel | Its capacity times 8 MiB is still a lot, and every connection's reader holds one more table | A capacity of 1 is enough. The control plane waiting is the point |
| `after the control plane settles` fails | A table that arrived late, with a lower generation, replaced the newest | The generation check. If you keep only the newest table, newest by what? Arrival, or generation? |
| `a table older than the one serving is refused` fails with `no "tenants: ..." line mentioning generation 2` | The old table is dropped without a log line | Log every rejection, with its generation |
| The module's gate fails on the retry check | `admin.rs` changed its acknowledgement | The pull request only moved `bind_private`. Leave `admin.rs`'s replies alone |

## Step 5: Compare with a worked review

Compare only after your own `REVIEW.md` is committed. Note what you missed and what you found that this review doesn't have. Both are normal: two good reviewers rarely write the same list.

<details>
<summary>A worked review</summary>

In a `REVIEW.md`, each finding's heading starts with `##`. They're smaller here to fit inside this page.

**Review of #31: Route each tenant to its origin**

Request changes: five blocking findings and one nit. The feature is the right shape: a whole table per update is easy to reason about, and the stream gets its own private socket. But a bad table takes down every tenant after the bad route, an old table can replace a new one, requests stall while a table is applied, and a flapping control plane can fill the proxy's memory. The tests pass because each one sends a few tenants, one table at a time, in order, on one connection, with nothing else running.

Every reproduction below runs from the top of the workspace with the pull request applied, after these commands:

```bash
cargo build --locked --target-dir target
mkdir -m 700 -p /tmp/edge-review
python3 tenants.py origins 127.0.0.1:7101 127.0.0.1:7102 > /dev/null &
target/debug/switchyard-edge managed 127.0.0.1:7100 127.0.0.1:7101 127.0.0.1:7102 /tmp/edge-review/admin.sock 2> /tmp/edge-review/proxy.err &
proxy=$!
S=/tmp/edge-review/tenants.sock P=127.0.0.1:7100
```

#### 1. [blocking] src/tenants.rs:55 One bad route takes every tenant after it off the proxy

`apply` clears the live table, then checks each route as it inserts it. When it reaches an invalid route it returns the error, and the table is left with only the routes before it. The generation still says the last good table is serving. With 50,000 tenants and a bad route at t-25000, half the sampled tenants get `404 no route` and the other half have moved to the rejected table's origins. That lasts until the control plane sends a good table, and nothing tells it to: the rejection only goes to stderr.

The description says a table with an invalid route is rejected. It is logged as rejected, and half of it is applied.

Why the tests pass: `rejects_an_invalid_route` starts from an empty table, so there's nothing to lose, and it checks only the generation.

Reproduce:

```bash
python3 tenants.py send $S 1:even && sleep 1 && python3 tenants.py routes $P
python3 tenants.py send $S '2:odd!25000' && sleep 1 && python3 tenants.py routes $P
cat /tmp/edge-review/proxy.err
```

```text
sent 1 table of 1.5 MiB in 0.0 s
1000 sampled tenants: 1000 as even
sent 1 table of 1.5 MiB in 0.0 s
1000 sampled tenants: 500 with no route, 500 as odd
tenants: generation 1 applied, 50000 routes
tenants: rejected: generation 2: invalid route for tenant "t-25000"
```

Fix: build the new table in a local `HashMap`, check every route, and replace the live one only when all of them are valid.

#### 2. [blocking] src/tenants.rs:65 An older table replaces a newer one

`apply` sets the generation to whatever arrives. Nothing compares it with the one serving. `admin.rs` refuses this case as `stale` (line 54), the rule lesson 01 set for every snapshot. Old tables do arrive late: from a control plane instance that has lost leadership and doesn't know it yet, or from a retry of a send made before the last change. The stream accepts any number of connections, and every one feeds the same queue, so two control plane instances, or one that reconnects while its old connection is still being read, can interleave their tables. The last to arrive wins, not the newest.

The description says "the latest table is the truth". It's the latest to arrive, which isn't the same thing.

Why the tests pass: the stream test sends generations 1, 2 and 3 in order on one connection.

Reproduce:

```bash
python3 tenants.py send $S 3:even && sleep 1
python3 tenants.py send $S 2:odd && sleep 1      # an old table, late
python3 tenants.py routes $P
cat /tmp/edge-review/proxy.err
```

```text
sent 1 table of 1.5 MiB in 0.0 s
sent 1 table of 1.5 MiB in 0.0 s
1000 sampled tenants: 1000 as odd
tenants: generation 3 applied, 50000 routes
tenants: generation 2 applied, 50000 routes
```

Finding 5's reproduction shows it without anyone sending an old table on purpose. Eight connections send generations 100 to 195 at once, and 43 of the 96 tables are applied after one with a higher generation. Which table is left serving depends on which connection the proxy happens to read last.

Fix: refuse any table whose generation isn't greater than the one serving, as `admin.rs` does, and log it as rejected.

#### 3. [blocking] src/tenants.rs:53 Every request waits while a table is parsed

`apply` takes the write lock first, then parses the whole line, clears the table and inserts every route. Each request calls `origin_for`, which needs the read lock, so every request waits for the whole parse. `std::sync::RwLock` also blocks the thread, so each waiting request holds a runtime worker as it waits.

Why the tests pass: they send no requests while a table is applied, and their tables have one to three tenants.

Reproduce: request latency at 200 requests a second, first with no updates, then with a new table every 100 ms:

```bash
python3 tenants.py send $S 1:even && sleep 1
python3 tenants.py latency $P 3
python3 tenants.py send $S 2-31:alt --every 0.1 & sleep 0.2; python3 tenants.py latency $P 3; wait $!
```

```text
sent 1 table of 1.5 MiB in 0.0 s
600 requests: p50 1.6 ms, p99 2.3 ms, max 3.9 ms
sent 30 tables of 1.5 MiB in 3.0 s
600 requests: p50 40.8 ms, p99 162.6 ms, max 179.2 ms
```

Fix: parse and check outside the lock. Take the write lock only to swap the new table in, and drop the old one after releasing the lock.

#### 4. [blocking] src/tenants.rs:80 Applying a table runs on a runtime worker

The apply loop is a Tokio task, and `apply` is synchronous: parsing, checking and inserting 50,000 routes is a long stretch of CPU with no `.await` in it. With a table every 100 ms and no requests at all, the sample below has two runtime workers at 56% and 17% of a CPU: that's the parsing, on the threads that serve requests. While a worker applies a table, it runs nothing else. Tasks waiting on that worker wait too, including connections that have nothing to do with tenants. Fixing finding 3 alone doesn't fix the latency. With only the parse moved out of the lock, I measured p99 at 108.0 ms with updates, against 1.8 ms without.

Why the tests pass: same as finding 3.

Reproduce: `top -H` shows each thread of the proxy. While tables arrive, with no requests at all, the runtime's workers are busy:

```bash
python3 tenants.py send $S 1:even && sleep 1
python3 tenants.py send $S 2-31:alt --every 0.1 > /dev/null & sleep 1; top -H -b -w 100 -n 2 -d 1 -p $proxy | awk '/^top -/ {n++} n == 2 && ($1 == "PID" || $1 ~ /^[0-9]+$/) {printf "%-8s %6s  %s\n", $1, $9, $12}' | head -5; wait $!
```

```text
sent 1 table of 1.5 MiB in 0.0 s
PID        %CPU  COMMAND
478651     56.0  tokio-rt-worker
478652     17.0  tokio-rt-worker
478649      0.0  switchyard-edge
```

Fix: apply on a thread of its own (`std::thread::spawn` with `blocking_recv`), or wrap each `apply` in `tokio::task::spawn_blocking`.

#### 5. [blocking] src/tenants.rs:79 The update queue has no bound

Each connection's reader hands every line to an unbounded channel and reads the next one at once. A line can be 8 MiB, and nothing limits how many wait. When the control plane sends faster than the proxy applies, which a debug build makes easy, every table it sends sits in memory. Nothing slows the control plane down, because the reader never stops reading.

The description says a large table never holds up the stream. That's the problem: holding up the stream is how a Unix socket tells the sender to slow down.

Why the tests pass: they send three small tables.

Reproduce: eight connections at once, as control plane instances replaying their backlog after a partition:

```bash
python3 tenants.py send $S 1:even && sleep 1 && grep VmRSS /proc/$proxy/status
python3 tenants.py send $S 100-195:alt --conns 8 && grep VmRSS /proc/$proxy/status
for i in 1 2 3 4 5 6; do sleep 5; grep VmRSS /proc/$proxy/status; done
awk '/ applied/ { if ($3 < last) n++; last = $3 } END { print n + 0, "tables applied after a newer one" }' /tmp/edge-review/proxy.err
```

```text
sent 1 table of 1.5 MiB in 0.0 s
VmRSS:	    9516 kB
sent 96 tables of 1.5 MiB over 8 connections in 0.4 s
VmRSS:	  165676 kB
VmRSS:	  114392 kB
VmRSS:	   15876 kB
VmRSS:	   15876 kB
VmRSS:	   15876 kB
VmRSS:	   15876 kB
VmRSS:	   15876 kB
43 tables applied after a newer one
```

Fix: a bounded channel, `mpsc::channel(1)`, with `send(line).await`. A reader then waits while the queue is full, the socket's buffer fills, and the control plane's writes block until the proxy catches up. Memory is then bounded by the number of connections times one table each.

#### 6. [nit] src/tenants.rs:91 Nothing tells the control plane what was applied

`admin.sock` answers every apply with its result and the generation serving. The tenant stream answers nothing. A sender can't tell an applied table from a rejected one, or from one still in the queue. The only record is a line on the proxy's stderr.

Reproduce:

```bash
python3 tenants.py send $S 1:even && python3 tenants.py send $S '2:odd!1'; echo "send exited $?"
sleep 1; cat /tmp/edge-review/proxy.err
```

```text
sent 1 table of 1.5 MiB in 0.0 s
sent 1 table of 1.5 MiB in 0.0 s
send exited 0
tenants: generation 1 applied, 50000 routes
tenants: rejected: generation 2: invalid route for tenant "t-00001"
```

Suggestion: write one acknowledgement line back per update, with the result and the generation serving, as `admin.sock` does.

</details>

## What you practised

- Reading a change for what it **creates**: each lock needs a short critical section, each task a reason to yield, each queue a bound.
- Holding new code to the rules the codebase already keeps: `admin.rs` refuses a stale generation and validates before it publishes, and the new stream did neither.
- Reproducing a suspicion with tools every Linux machine has: the proxy's log, a latency probe, `VmRSS` from `/proc`, and `top -H` for each thread.
- Fixing to a measurable bar, then proving the tests would now catch a regression.

Next: back to [the module](README.md) for the checkpoint, or on to [the capstone](../04-capstone-programmable-edge-proxy/README.md).
