# Triage lab gate

> This page gives the answers away. Read it after you've committed your `TRIAGE.md` ([the lab](../triage-lab.md), step 3).

```bash
bash "$blueprint/ownership/gate/triage-lab.sh" ~/path/to/your/core-08-repository
```

The gate runs on your Core 08 repository with the [inherited changes](../triage-lab.md#the-inherited-changes) applied and your fixes made. It needs Go, Rust, `curl` and `openssl`, and port 19443 free. It takes about a minute, then runs the [Core 08 gate](../../2-core/08-shipping-safely/gate/README.md).

## What it checks

**`TRIAGE.md`.** [check-triage](check-triage/main.go) reads its shape: at least three `## N.` entries numbered in order, each tagged `[fix]`, `[mitigate]` or `[leave]`, with a `Why:` line and an `Evidence:` line followed by a code block. At least one is a `[leave]`, and the first isn't. It can't judge whether the triage is right.

**Static checks and tests.** `gofmt -l .` lists nothing, `go vet ./...` is clean, and `go test -race ./...` passes.

Then the gate builds your `metad`, `ship-gateway` and the Rust writer, and starts three peers and a gateway the way `ops/triage/up.sh` does, on port 19443. It reads `ELECTION_TICKS` and `GATEWAY_NOFILE` from your `ops/triage/switchyard.env`. The [driver](triage/main.go) then triggers each problem the lab expects you to fix, in this order.

| Check | What the driver does | Passes when |
|---|---|---|
| `noisy client` | 48 workers send `put`s as the importer, which pause 50 ms after each `429`. After 2 s, two writer workers and two reader workers send commands for 8 s. Before all that, the same four had 4 s to themselves. | Every writer and reader command gets `200`, nine in ten (p90) within four times what the four needed by themselves, and the importer gets at least 20 `200`s. |
| `elections` (stalls) | With the importer and a writer keeping the leader busy, it stops whichever peer leads with `SIGSTOP` for 100 ms, 15 times, a second apart. | The highest term any peer reports is the same afterwards, so no peer even campaigned. |
| `elections` (failover) | It stops the leader and keeps it stopped. | Another peer reports itself leader within 3 s. |
| `file descriptors` | It has counted the gateway's open files in `/proc/PID/fd` before the first check. Now it runs the importer at 48 in flight plus a writer and a reader while it forces five leader changes (stop the leader, wait for a new one, resume it). It stops the load and waits 5 s, longer than metad's 3 s idle timeout. | The gateway holds at most 16 more open files than at the start. |

## Why each check catches its problem

**The descriptor leak.** When a follower answers `409`, the inherited gateway moves on to the next peer without closing the response body. Go's HTTP client returns a connection to its pool only once the body is read to the end and closed, so each of those connections stays open, and so does its descriptor. That happens to every command in flight while the leader changes, and to every command during an election, when all three peers answer `409`. On the inherited code the gateway started with 9 open files, and five seconds after the load stopped it held 3,756 ([gate-inherited.txt](../evidence/triage/gate-inherited.txt)). With every fix but that one, it went from 17 to 85 ([gate-leak.txt](../evidence/triage/gate-leak.txt)). A fixed gateway goes back to where it started: 11 at the start, 7 at the end ([gate-fix.txt](../evidence/triage/gate-fix.txt)).

**The thrashing elections.** A leader sends an empty append every 3 ticks (75 ms) when it has nothing else to send. `ELECTION_TICKS=2` makes a follower campaign after 2 to 3 ticks without hearing from it: less than one heartbeat interval. A busy leader that pauses for one slow `fsync` is replaced, and every command in flight is answered `409` and tried again. With every other fix in place, 15 stalls of 100 ms took the highest term from 2 to 36 ([gate-ticks.txt](../evidence/triage/gate-ticks.txt)). The failover check stops the opposite mistake: a timeout so long that a dead leader leaves clients waiting.

**The noisy client.** Every command goes through the leader's log, one batch at a time, and the disk decides how fast that goes. The importer's 48 commands in flight sit in the same queue as everyone else's, so the writer waits behind them. In the running scenario, a writer's p99 was about 330 ms with the importer running and about 22 ms with it paused ([t07-noisy.txt](../evidence/triage/t07-noisy.txt)); in the gate, on the inherited code, its p90 was 281 ms, against 30 ms before the importer started ([gate-inherited.txt](../evidence/triage/gate-inherited.txt)). The fixed gateway stays at about twice the quiet number, and the inherited one at nine times. On a disk that's ten times faster every number is smaller, and the inherited one was still at six times. That's why the limit is a multiple, not a number of milliseconds. A limit per client identity at the gateway keeps the importer's queue short. It isn't free: with 4 in flight the importer completed about 100 commands a second, against about 200 with 48 ([gate-fix.txt](../evidence/triage/gate-fix.txt), [gate-limit.txt](../evidence/triage/gate-limit.txt)). A nightly job can afford to finish later; the writers couldn't afford to be fifteen times slower.

**What the gate doesn't check.** The handshake errors in the gateway log and the missing latency numbers are real, and neither one harms a client. The gate doesn't check what you did about them, and the lab expects you to leave them alone. Your `TRIAGE.md` should say so, and why.

## The three partial fixes

To check that each check catches its own problem and nothing else, the gate was run on a reference fix with one of its three fixes removed each time ([evidence](../evidence/README.md)):

| Variant | Fails | Passes |
|---|---|---|
| Everything but closing the `409` bodies | `file descriptors` | `noisy client`, `elections` |
| Everything but the per-client limit | `noisy client` | `elections`, `file descriptors` |
| Everything but the election timeout | `elections` | `noisy client`, `file descriptors` |
