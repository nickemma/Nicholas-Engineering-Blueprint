# Exercises: shipping safely

This page has two parts, and neither has solution code.

- **Extend what you built.** You add two features to the gateway, without step-by-step help.
- **A new project:** a game day for your Switchyard API from Core 03, with a probe of your own.

Both parts are optional practice. The module is done when [the gate](gate/README.md) passes.

## Extend what you built

**Time:** about 4 hours for Extension 1 and 3 hours for Extension 2.

Each extension says what the finished code must do, not how to write it. Everything it needs was taught in this module or earlier, and the hints name the few standard-library pieces that weren't. The hints are folded away: open one only when you're stuck. The first says where to look, and the second names the idea. There's no checker: you prove it works with your own tests, your own session and the module's gate.

Work on a branch, so your code stays exactly as the lessons left it:

~~~bash
cd ~/switchyard-metad
git switch -c extend/core-08
~~~

When you're done, commit there and `git switch main` before you start the next module.

### Extension 1: revoke a certificate without a restart (after lesson 04)

1. **What you're adding:** lesson 03 issued the writer a certificate valid for a day, and noted that a real deployment also needs a way to revoke one. If the writer's laptop is stolen at 9 a.m., a day is a long time. You'll give the gateway a list of revoked serial numbers that it re-reads when told to, without dropping anyone else's connections. And you'll close the gap that's easy to miss: a client that connected before you revoked it.
2. **The finished result:**
   - `ship-gateway -revoked FILE` reads a list of revoked certificate serial numbers: one per line, in hexadecimal, as `openssl x509 -noout -serial` prints them, with or without the `serial=`, in either case. Blank lines and lines starting with `#` are ignored. Any other line is refused, and the error names its line number. Without `-revoked`, the gateway behaves exactly as before.
   - The file must be a regular file of at most 1 MiB that nobody but its owner can write. Otherwise the gateway refuses to start. It needn't be secret, but whoever can write it decides who gets in.
   - On `SIGHUP`, the gateway reads the file again. A good file replaces the list and logs `revocations=N`. A bad one keeps the old list in force and logs `revocations reload failed, keeping N:` and the reason. The log shows counts, never serial numbers.
   - **A revoked certificate fails the TLS handshake.** And a connection that was opened before the certificate was revoked gets `403 certificate revoked` on its next request, after which the gateway closes it.
3. **A sample session,** with lesson 04's lab and stand-in `metad`, and the gateway started with `-revoked $lab/revoked` on an empty, owner-only file:

   ~~~text
   $ call writer '{"Op":"put","Key":"mode","Value":"canary-7f3a"}'
   {"found":true}
     -> HTTP 200
   $ openssl x509 -in $c/writer.crt -noout -serial | tee -a $lab/revoked
   serial=130A5F1477B89CEF80D22AF4E8FD3ACC8FFA1868
   $ kill -HUP $gpid
   $ call writer '{"Op":"get","Key":"mode"}'
   curl: (56) OpenSSL SSL_read: OpenSSL/3.0.13: error:0A000412:SSL routines::sslv3 alert bad certificate, errno 0
     -> HTTP 000
   $ call reader '{"Op":"get","Key":"mode"}'
   {"found":true,"value":"canary-7f3a"}
     -> HTTP 200
   $ chmod 664 $lab/revoked && kill -HUP $gpid
   $ call writer '{"Op":"get","Key":"mode"}'
   curl: (56) OpenSSL SSL_read: OpenSSL/3.0.13: error:0A000412:SSL routines::sslv3 alert bad certificate, errno 0
     -> HTTP 000
   $ cat $lab/gateway.log
   revocations=0
   listen=127.0.0.1:8443
   command status=200
   revocations=1
   command status=200
   revocations reload failed, keeping 1: revocation list requires a small regular file that only its owner can write
   ~~~

   (Timestamps trimmed from the log; your serial number will differ.) `curl` opens a new connection each time, so it only shows the handshake. For the other half, write a small Python client (`http.client` over `ssl`, with the writer's certificate) that keeps one connection open, and between its two requests adds the writer's serial to the list and sends `SIGHUP`:

   ~~~text
   $ python3 ~/scratch/keepalive.py
   first request: HTTP 200 {"found":true,"value":"canary-7f3a"}
   writer revoked; the same connection sends again
   second request: HTTP 403 certificate revoked
   ~~~

4. **Tests you write,** without a network or real certificates, as in lesson 04: the file format (comments, blank lines, `serial=`, case, leading zeros, and a bad line refused by number); a file others can write is refused; a failed reload keeps the old list, and an empty file clears it; the TLS configuration's connection check refuses a certificate whose serial is listed and accepts one whose isn't (an `x509.Certificate` with only a serial number is enough); and a request on a connection whose certificate is revoked after the handshake gets 403 and never reaches the gateway's handler. Then check that each test fails on a scratch copy with the matching mistake: a failed reload that empties the list; accepting a group-writable file; comparing serial numbers as text. One mistake your unit tests can't catch: a per-request check you wrote and tested but never wired into `main`. Only the keep-alive session catches that one, so run it.
5. **Done when:** your tests pass, both sessions above behave the same on yours, `gofmt -l .` prints nothing and `go vet ./...` is clean, and the module's gate passes.
6. **Stretch goals:**
   - Real deployments distribute revocations with CRLs or OCSP, or avoid them with certificates that live for minutes. Compare those with your file: who vouches for the list, how it reaches ten gateways, and what happens when it can't be fetched.
   - Reload when the file changes, instead of on `SIGHUP`. What can go wrong if the gateway reads the file while an editor is halfway through writing it, and how does lesson 07's `restore-upstream.sh` avoid the same problem?

<details>
<summary>Hint 1: where to look</summary>

Lesson 03's `TLSConfig` builds the server's `tls.Config`, and `loadPair` reads an owner-restricted file safely, checking the descriptor it reads from. Lesson 04's `main` already handles `SIGTERM`, and wraps the listener in TLS. In a handler, `r.TLS` holds the connection's certificates, as `Principal` uses.

</details>

<details>
<summary>Hint 2: the ideas</summary>

`tls.Config` has a `VerifyConnection` field: a function that runs on every handshake after the certificate chain is verified, and fails the handshake if it returns an error. Compare serial numbers as numbers: `math/big`'s `SetString(text, 16)` parses hex, so `0A` and `a` are equal. Handshakes run on many goroutines while a reload replaces the list, so guard it with a `sync.RWMutex`. `signal.Notify` delivers `SIGHUP` to a channel. Wrap the gateway's handler in one that checks `r.TLS.PeerCertificates[0]` first, and sets `Connection: close` when it refuses.

</details>

### Extension 2: refuse a bad upstream before it ships (after lesson 07)

1. **What you're adding:** in the game day, a configuration naming a missing socket started without complaint, and failed every request until the alert fired and someone rolled back. Lesson 07's diagnosis also warned that a socket file can outlive its server, so `test -S` proves little. You'll make the gateway able to check a configuration by actually using it, once, without serving anyone. Then you'll write a deploy script that only switches the gateway to a new upstream if that check passes.
2. **The finished result:**
   - `ship-gateway -check KEY`, with the same flags as a normal start, runs every startup check (socket directory, key file, certificates, and the revocation list if you did Extension 1). It then reads `KEY` through the configured upstream exactly as a client's read is forwarded, with the same 750 ms limit, and exits without listening.
   - If the read gets an answer, it prints `check ok: PATH answered a read in N ms` and exits 0. A key that doesn't exist still counts: `{"found":false}` comes from a working upstream. Anything else exits 1 with the reason: no socket, a socket file nobody is serving, an answer other than `200` (a `metad` follower answers with its leader's ID), an answer that isn't metadata, or no answer within 750 ms.
   - `ops/deploy-upstream.sh GATEWAY CERTS KEY NEW ACTIVE` runs that check with `NEW` as the upstream. Only if it passes does it replace the `ACTIVE` file, atomically, as lesson 07's restore does, and print `deployed:` with the check's line. Otherwise it prints `refused NEW:` and the reason, exits 1, and leaves `ACTIVE` exactly as it was. Restarting the gateway stays the runbook's step.
   - The gateway's normal behaviour doesn't change, and the gate still passes.
3. **A sample session,** with three stand-in peers: `peer1` and `peer2` running, `peer3` killed with `kill -9` (its socket file stays behind), and `peer4` never started. The active upstream is `peer1`, and `deploy` runs `ops/deploy-upstream.sh` with the lab's gateway binary, certificates and the key `ready`:

   ~~~text
   $ test -S $lab/run/peer3.sock && echo "peer3.sock is a socket"
   peer3.sock is a socket
   $ deploy $lab/run/peer3.sock; echo "exit status: $?"
   refused /home/ada/scratch/l07/run/peer3.sock: Post "http://metad/command": dial unix /home/ada/scratch/l07/run/peer3.sock: connect: connection refused
   exit status: 1
   $ deploy $lab/run/peer4.sock; echo "exit status: $?"
   refused /home/ada/scratch/l07/run/peer4.sock: Post "http://metad/command": dial unix /home/ada/scratch/l07/run/peer4.sock: connect: no such file or directory
   exit status: 1
   $ cat $lab/upstream
   /home/ada/scratch/l07/run/peer1.sock
   $ deploy $lab/run/peer2.sock; echo "exit status: $?"
   deployed: check ok: /home/ada/scratch/l07/run/peer2.sock answered a read in 1 ms
   exit status: 0
   $ cat $lab/upstream
   /home/ada/scratch/l07/run/peer2.sock
   ~~~

   `test -S` says `peer3.sock` is a socket. The check says nobody answers it.
4. **Tests you write,** against a fake upstream as in lesson 04's tests (no socket needed): a missing key passes; a `503` with a leader's ID fails; an answer that isn't metadata fails; an upstream that takes a second fails, and the check gives up within about 750 ms; a refused connection fails. Lesson 04's gateway tests keep passing. Then check that each test or session fails on a scratch copy with the matching mistake: accepting any status; checking without a deadline; a deploy script that writes `ACTIVE` before running the check (your session's `cat` shows the bad path, even though it printed `refused`).
5. **Done when:** your tests pass, the session above behaves the same on yours, `gofmt -l .` prints nothing and `go vet ./...` is clean, and the module's gate passes.
6. **Stretch goals:**
   - Run the check against each peer's socket in the real three-peer cluster from Core 07. Which pass, and why? What does that tell you about which socket the gateway should be given?
   - Change the runbook's rollback to use the check too, so a rollback can't restore a configuration that's also broken.

<details>
<summary>Hint 1: where to look</summary>

Lesson 04's handler builds the upstream request, bounds it to 750 ms and distrusts the answer: that's exactly the read the check should make. Lesson 07's `restore-upstream.sh` replaces the active file atomically. Lesson 04's tests use a `transportFunc` in place of a socket.

</details>

<details>
<summary>Hint 2: the ideas</summary>

Move the part of the handler that sends a command upstream and checks the answer into a function, and have both the handler and the check call it, so the two can never disagree about what "working" means. Run the check after the startup checks and before `net.Listen`. In the script, capture the check's output with `if ! out=$(...); then`, and only after it passes use the same `mktemp` and `mv -fT` as `restore-upstream.sh`.

</details>

## Exercise 1: a game day for Switchyard

1. **What you're doing:** running lessons 05 and 07 against a different service: your Switchyard API from [Core 03](../03-docker-and-postgres/README.md), in its Docker Compose stack. You write a probe that reads a seeded job the way a client would, deploy a configuration that's valid but wrong, watch the alert fire, diagnose it from the outside in, roll back to the configuration you proved good, and write it up.
2. **The finished result:**
   - **The stack.** The API reads extra settings from `switchyard.env` (compose's `env_file:`), and listens on a fixed host port, `127.0.0.1:18080`, so the probe's address survives a redeploy. Core 03 let Docker pick the port, which changes every time the container is recreated.
   - `yardprobe seed -api URL -save FILE` creates a **canary** job whose description is a random value, such as `canary-3f9a61c2`, and saves the job's id and the value in FILE, readable only by you. It prints the id, never the value.
   - `yardprobe watch -api URL -canary FILE [-count N] [-interval D] [-deadline D]` reads the canary job every interval (250 ms by default), and prints one line per attempt: the time, the attempt number, its outcome, the window's good count and any transition. Every attempt gets exactly one outcome: `good` (200, the right value, inside the deadline, 500 ms by default), `http` (any other status), `response` (a 200 with the wrong value or a body that isn't a job), `deadline` (no complete answer in time), or `transport` (no connection). The alert fires when fewer than 3 of the last 4 are good, and clears when 3 are good again. `-count 0`, the default, runs until you press Ctrl-C.
   - `ops/restore-config.sh GOOD ACTIVE` puts back the configuration a drill proved good, and refuses if GOOD has changed since then. It replaces ACTIVE atomically.
   - `ops/drill.sh [PROBE]` runs the whole game day and prints a timeline: it seeds a canary and starts the probe, waits for a healthy baseline and saves that configuration as known good, deploys `REQUEST_TIMEOUT=100us` (meant to be 100 ms), waits for the alert, records what it checked to diagnose it, rolls back, waits for the alert to clear, reads the canary back, and searches the probe's output and the API's log for the canary's value. If the alert never fires or never clears, or the value turns up in a log, it prints `FAIL` and the reason, and exits 1. PROBE lets you run it with a different probe binary.
   - A README with your SLI and the drill's prediction (written before the first run), a runbook, and a postmortem.
3. **A sample session,** in your Switchyard directory with the stack up. First, each outcome on purpose:

   ~~~text
   $ yardprobe seed -api http://127.0.0.1:18080 -save canary.txt
   seeded job 19; its value is in canary.txt
   $ yardprobe watch -api http://127.0.0.1:18080 -canary canary.txt -count 3
   08:20:10.594 attempt 1: good (200), 1/1 good
   08:20:10.844 attempt 2: good (200), 2/2 good
   08:20:11.093 attempt 3: good (200), 3/3 good
   $ yardprobe watch -api http://127.0.0.1:18080 -canary wrong.txt -count 1
   08:20:11.105 attempt 1: response (200), 0/1 good
   $ yardprobe watch -api http://127.0.0.1:18080 -canary missing.txt -count 1
   08:20:11.114 attempt 1: http (404), 0/1 good
   $ yardprobe watch -api http://127.0.0.1:1 -canary canary.txt -count 1
   08:20:11.122 attempt 1: transport, 0/1 good
   $ docker compose pause api
    Container c08ex1-api-1 Paused
   $ yardprobe watch -api http://127.0.0.1:18080 -canary canary.txt -count 1
   08:20:12.059 attempt 1: deadline, 0/1 good
   $ docker compose unpause api
    Container c08ex1-api-1 Unpaused
   $ yardprobe watch -api http://127.0.0.1:18080 -canary nothing.txt; echo "exit status: $?"
   yardprobe: open nothing.txt: no such file or directory
   exit status: 1
   $ yardprobe watch -api http://127.0.0.1:18080 -canary canary.txt -count -1; echo "exit status: $?"
   usage: yardprobe seed -api URL -save FILE | watch -api URL -canary FILE [-count N] [-interval D] [-deadline D]
   exit status: 2
   ~~~

   `wrong.txt` holds the canary's id with a different value, and `missing.txt` an id that doesn't exist. A paused container still has its connections accepted by the kernel, but nothing reads them, so the probe gets a connection and no answer. Then the game day:

   ~~~text
   $ ops/drill.sh
   08:20:15.821 baseline: four good observations; saved this configuration as known good
   08:20:15.824 fault: deploying REQUEST_TIMEOUT=100us, meant to be 100ms
   08:20:19.232 alert: 08:20:16.959 attempt 9: transport, 2/4 good, ALERT FIRING
   08:20:20.361 diagnosis: /health 200; job read 500 in 0.002420s; postgres healthy; running REQUEST_TIMEOUT=100us, known good REQUEST_TIMEOUT=2s
   08:20:23.797 rollback: restored the known-good configuration and recreated the api container
   08:20:24.034 recovery: 08:20:23.961 attempt 37: good (200), 3/4 good, alert cleared; the canary read back unchanged
   08:20:24.372 privacy: the canary's value is in neither the probe's output nor the API's log
   ~~~

   And part of what the probe saw, in `drill/observations.log`:

   ~~~text
   08:20:16.461 attempt 7: good (200), 4/4 good
   08:20:16.709 attempt 8: transport, 3/4 good
   08:20:16.959 attempt 9: transport, 2/4 good, ALERT FIRING
   ...
   08:20:18.709 attempt 16: transport, 0/4 good
   08:20:18.961 attempt 17: http (500), 0/4 good
   ...
   08:20:20.959 attempt 25: http (500), 0/4 good
   08:20:21.209 attempt 26: transport, 0/4 good
   ...
   08:20:23.461 attempt 35: good (200), 1/4 good
   08:20:23.710 attempt 36: good (200), 2/4 good
   08:20:23.961 attempt 37: good (200), 3/4 good, alert cleared
   ~~~

   Read it against the prediction. The alert fired 1.14 s after the fault, but **not because of the fault**: `docker compose up` stops the old container before it starts the new one, so every deploy here is about 2 s with no API at all, and that alone fires a 3-of-4 window at 250 ms. The first `500` came 3.1 s after the fault. `/health` said 200 throughout, and a job read failed in 2 ms with PostgreSQL healthy, which points at the API's own configuration rather than the database. The rollback cost another 2 s of `transport`, and the alert cleared 8.1 s after the fault. Your times will differ; the shape shouldn't. Last, the negative control, with a copy of the probe whose failed attempts never enter the window:

   ~~~text
   $ ops/drill.sh yardprobe-dropfail; echo "exit status: $?"
   08:20:27.608 baseline: four good observations; saved this configuration as known good
   08:20:27.611 fault: deploying REQUEST_TIMEOUT=100us, meant to be 100ms
   08:20:46.886 FAIL: the alert never fired
   exit status: 1
   ~~~

4. **Done when:**
   1. The sessions above behave the same on yours.
   2. Your README states the SLI before the first drill: what counts as a good attempt, that every attempt counts in the denominator, the deadline, the window and the threshold. It also has the prediction: what fires, within how many attempts, and what recovery looks like.
   3. Your tests drive `observe`, or whatever does one attempt, against `httptest` servers, and get each outcome: the right value, a wrong value, a body that isn't JSON, a `500`, a server too slow for the deadline, and a closed one. Others drive the window: it doesn't fire before it holds four attempts, fires on the second failure after four good ones, and clears at 3 of 4. `go test -race` passes. **The drill can't stand in for these:** the alert fired on the redeploy's own `transport` failures, so a probe that ignored every `500` would still have passed it.
   4. A probe whose failed attempts never enter the window makes your drill fail, and the copy's unit tests still pass. That's why the negative control exists.
   5. `restore-config.sh` refuses a known-good file you've edited since the drill saved it, and leaves the active one untouched.
   6. Your runbook can be followed by someone else from a clean stack, and tells two diagnoses apart: this one, and the database being down (stop PostgreSQL with `docker compose stop postgres` and record what changes).
   7. Your postmortem has a timeline in UTC from the drill's output, the impact as a client saw it (which request failed, for how long), the causes, including the deploy's own outage, and one follow-up you can test.
5. **Stretch goals:**
   - Give the probe credentials of its own. Serve the API over TLS with client certificates from lesson 03's CA, give `yardprobe` its own certificate, and add the TLS failures to the outcomes.
   - Work out the cost: run the probe every 15 seconds instead, and say how much of a month's 99.9% budget (lesson 05) one drill like this spends, including the two redeploys.
6. **Hints:** lessons 05 (the outcomes, the window, and the probe that's a real client), 07 (the rollback that can't make things worse, diagnosis from the outside in, the negative control, and the postmortem), and 04 (keeping secrets out of logs). Foundations 01 lesson 01 has `sha256sum --check`: save a checksum beside the known-good file when the baseline passes. `context.WithTimeout` around each attempt covers the whole request, including reading the body, and `errors.Is(err, context.DeadlineExceeded)` tells a deadline from a refused connection. `docker inspect` on the api container lists the environment it is really running with. **Check the fault fails every time before you build a drill on it:** in the reference run, `REQUEST_TIMEOUT=1ms` wasn't a fault at all once the pool was warm, because a read finished in under a millisecond, while `100us` failed all 300 of 300 reads. With PostgreSQL stopped, the API answered `503` after its 100 ms acquire timeout instead.

For a bigger project in the same spirit, [beacon](exercise-beacon-and-two-regions.md) runs synthetic monitoring on Kubernetes. Do it after the [Kubernetes and delivery](../../3-tracks/shared-units/kubernetes-and-delivery/README.md) and [AWS and Terraform](../../3-tracks/shared-units/aws-and-terraform/README.md) units, which it needs.
