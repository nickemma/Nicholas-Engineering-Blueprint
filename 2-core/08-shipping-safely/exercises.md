# Exercises: shipping safely

This page has two parts, and neither has solution code.

- **Extend what you built.** You add two features to the gateway, without step-by-step help.
- **A new project:** probe and recover a service of your own choice.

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

## Exercise 1: probe and recover a service

Choose a service you can run locally and seed with a synthetic value. Build a process that has its own credentials and observes the client contract. Choose a fault that leaves the process running while a user-visible request fails.

### Acceptance checks

1. Write the good outcome, eligible denominator, deadline, window, and threshold before running the fault.
2. Prove that four distinct bad outcomes all count. Use a timeout, unreachable endpoint, unsuccessful response, and incorrect value.
3. Record a healthy baseline and trigger the chosen fault. Capture an alert event within the window you set.
4. Give another reader a runbook they can follow from a clean lab. It must describe the signals that distinguish at least two plausible diagnoses.
5. Apply the rollback, record the clear transition, and independently verify the original seeded value.
6. Remove failed observations in a disposable probe variant. The same fault drill must detect that missing alert.
7. Search the stated log and observation files for the synthetic value. Write a short postmortem with the observed impact, timeline, and one follow-up you can test.

### Additional practice

[beacon, synthetic monitoring](exercise-beacon-and-two-regions.md)
