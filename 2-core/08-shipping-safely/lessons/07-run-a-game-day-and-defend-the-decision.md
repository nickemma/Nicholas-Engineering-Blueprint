# 07 Run a game day and defend the decision

> Module: Shipping safely · Time: ~6 h · Builds on: 06

## The problem

Here's an incident that happens in every company that runs services. Someone deploys a configuration change. It's valid (the syntax checks pass, the process starts, the port opens) but it names a backend that isn't there. Process monitoring stays green. The on-call engineer is paged by users, not by monitoring, and then, under pressure, has to work out what changed, find the last configuration that worked, put it back without making things worse, and prove that users are really fine again.

Teams that handle this well have practised it. A **game day** is a planned, controlled incident: you break the system on purpose, in a way you've predicted, and check that your alert fires, your runbook works, and your recovery really recovers, before it happens for real. Afterwards you write it up as if it were real, a **postmortem**, and use the evidence to defend (or change) the design.

This lesson runs exactly that incident against everything this module built: a gateway restarted with a missing upstream socket, the probe from lesson 05 watching from outside, and a rollback that must bring the original value back.

## The mental model

~~~text
 time ──────────────────────────────────────────────────────────────────▶
 probe:   ✓ ✓ ✓ ✓ │ ✗ ✗ ─ ─ ─ ─ ─ ─ ✓ ✓ ✓
                  │     ▲             ▲   ▲
               fault  alert fires   roll  alert clears
 (gateway restarted    (2/4 good)   back  (3/4 good) + the original value reads back
  with a missing                    │
  upstream socket)      diagnose: TLS works? 403 or 503? which socket is configured?

 time to detect = alert − fault          time to recover = clear − fault
~~~

## The pattern

**Predict, break, watch from outside, restore what was known to work, and prove recovery the way a client would.** Write down what you expect before you start. Diagnose from the outside in, with each check ruling out a layer. Roll back to a configuration you **saved** and **validated**, rather than improvising a fix. Call it recovered only when the same external probe says so, and a real read returns the real value.

## The prediction

Write this down before you run anything: start with a full window of four good observations. Replace the upstream with a missing Unix socket and restart the gateway. Expect the alert within four bad observations. Diagnose the route, restore the previous configuration, and bring the ratio back to three of four. The recovered read must return the same value. Then repeat the test with a probe that silently excludes failed attempts, and expect **that** run to miss the outage.

## Build it

### Step 1: A rollback that can't make things worse

The gateway's active upstream is a one-line file holding a socket path, and a saved copy holds the last one known to work. Rolling back means copying the saved path over the active one. Even that small step has two ways to go wrong under pressure: restoring a path that's **also** broken, and leaving a half-written file if something interrupts the copy.

**Your turn.** Write `ops/restore-upstream.sh GOOD ACTIVE`, which reads the saved socket path from `GOOD`, refuses unless it's an absolute path to a socket that exists **now**, and replaces `ACTIVE` atomically, so a reader sees either the old file or the new one, never a partial one.

<details>
<summary>Hint</summary>

`[[ -S path ]]` tests for a socket. For an atomic replacement, write the new content to a temporary file **in the same directory** (`mktemp "$(dirname -- "$active")/.upstream.XXXXXXXX"`), then `mv` it over the active file: a rename within one filesystem is atomic.

</details>

<details>
<summary>The answer</summary>

Create `ops/restore-upstream.sh`.

<!-- file: ops/restore-upstream.sh -->
~~~bash
#!/usr/bin/env bash
set -euo pipefail
umask 077

good=$1
active=$2
IFS= read -r socket < "$good"
[[ "$socket" == /* && -S "$socket" ]] || { echo 'saved upstream is not a socket' >&2; exit 1; }
next=$(mktemp "$(dirname -- "$active")/.upstream.XXXXXXXX")
trap 'rm -f -- "$next"' EXIT
printf '%s\n' "$socket" > "$next"
mv -fT -- "$next" "$active"
~~~

</details>

- `umask 077`, as in lesson 03: the staged file is private from the moment it exists.
- `IFS= read -r socket < "$good"` reads exactly one line, without trimming spaces or interpreting backslashes.
- The check `[[ "$socket" == /* && -S "$socket" ]]` refuses a relative path or anything that isn't a live socket, so a rollback can't swap one broken configuration for another.
- `mktemp` in the **same directory** matters: `mv` across filesystems is a copy and a delete, which isn't atomic. Within one directory it's a single `rename`. `mv -fT` replaces the target as a file, even if someone made it a directory, and the `trap` removes the staged file if anything fails first.
- It never edits the saved file. Lesson 04's gateway checks the socket's directory is private at startup, so the restored path is checked again when the gateway restarts.

### Step 2: Diagnose from the outside in

When the alert fires, you know clients are failing, not why. Each check rules out a layer. You've already seen every answer in this module:

| Ask a known-good reader request | You see | It means | You saw it in |
|---|---|---|---|
| Does the TLS handshake complete? | `alert certificate required`, `unknown ca` | Credentials or trust configuration | Lesson 03 |
| Does an authorized request get past the policy? | `403 command forbidden` | A verified client without permission | Lesson 04 |
| Does an authorized request get an answer? | `503 upstream unavailable` | The path **beyond** TLS and policy: the gateway's upstream | Lessons 04 and 05 |

In this incident, TLS works and the policy passes, but every authorized request gets 503. So look at the upstream the gateway was given. The [runbook](../runbook.md) does exactly that:

~~~bash
IFS= read -r configured < "$lab/upstream"
IFS= read -r saved < "$lab/known-upstream"
printf 'active socket path: %s\nsaved socket path: %s\n' "$configured" "$saved"
test -S "$saved"
~~~

The active path names a socket that doesn't exist; the saved one does. That's enough to justify a rollback. It's not proof that the saved peer serves reads: a socket file can outlive its server. That's why recovery is judged by the probe, not by `test -S`.

### Step 3: Run the game day

The module's gate runs the whole incident on your code: a three-peer Core 07 cluster seeded with a known metadata value, the gateway against the elected leader, and the probe from lesson 05 reading continuously. It checks the boundaries first, then breaks the upstream, then follows the runbook. Run it from your project, with your `$blueprint` checkout:

~~~bash
test -z "$(gofmt -l ./internal/edge ./internal/sli ./cmd/ship-gateway ./cmd/ship-probe)" && go vet ./internal/edge ./internal/sli ./cmd/ship-gateway ./cmd/ship-probe && go test -race -count=1 ./internal/edge ./internal/sli ./cmd/ship-gateway ./cmd/ship-probe && bash "$blueprint/2-core/08-shipping-safely/gate/run.sh" "$PWD"
~~~

<!-- run: test -z "$(gofmt -l ./internal/edge ./internal/sli ./cmd/ship-gateway ./cmd/ship-probe)" && go vet ./internal/edge ./internal/sli ./cmd/ship-gateway ./cmd/ship-probe && go test -race -count=1 ./internal/edge ./internal/sli ./cmd/ship-gateway ./cmd/ship-probe && bash "$BLUEPRINT_ROOT/2-core/08-shipping-safely/gate/run.sh" "$PWD" -->

~~~text
2026-11-29T14:26:40.545+00:00 TLS rejected missing and untrusted credentials; roles enforced read/write permissions
2026-11-29T14:26:40.962+00:00 baseline: four good observations in the window
2026-11-29T14:26:40.965+00:00 fault: deployed a configuration with an unavailable upstream socket
2026-11-29T14:26:42.106+00:00 alert: firing at attempt 6 (2/4 good)
2026-11-29T14:26:42.119+00:00 diagnosis: TLS and the gateway work; configured upstream socket is missing
2026-11-29T14:26:42.147+00:00 rollback: restored the saved upstream configuration
2026-11-29T14:26:43.599+00:00 recovery: alert cleared and the original value was readable (3/4 good)
2026-11-29T14:26:43.609+00:00 privacy: gateway, probe, and peer logs omitted the synthetic key, value, and private-key material
...
FAIL failed HTTP probes never triggered the alert
negative control: caught the probe that dropped failed attempts
~~~

(The peers' own logs, printed between, are left out.) Check the run against the prediction, line by line:

- **Boundaries held** before anything broke: missing and untrusted certificates were rejected at TLS, and a reader's write was refused.
- **Time to detect:** fault at :40.965, alert at :42.106, which is **1.14 s**, on the sixth attempt, with 2 of 4 good. That's inside the predicted four bad observations.
- **Diagnosis and rollback** came 13 ms and 41 ms after the alert. Here the harness is the operator, so these are fast. On a real incident, this is where the minutes go, and why the runbook exists.
- **Time to recover:** the alert cleared at :43.599, **2.63 s** after the fault, and the original value was read back through mTLS, the same check a client would make.
- **Privacy:** after all that, the gate scanned every log for the synthetic key, value and private-key material, and found none.

Your timestamps will differ. The reference run a week earlier had the same shape: alert after 1.13 s, cleared after 2.58 s. Two runs agreeing is part of the evidence. [This run](../evidence/07-game-day-rerun.txt) · [Reference run](../evidence/07-game-day.txt)

### Step 4: The negative control

The last two lines are the gate checking **itself**. It rebuilt the probe with one change, applied with Go's `-overlay` flag so your source isn't touched: failed observations return early without entering the window. That's lesson 05's "network noise" mistake. Then it ran the whole game day again with that probe, and **required** it to fail: `FAIL failed HTTP probes never triggered the alert`. Only then does the gate pass.

This is lesson 06's idea, applied to the alert. A game day that passes with a broken probe would prove nothing. Because this one demonstrably fails when failures are dropped, its pass means the alert is really watching.

### Step 5: Write the postmortem, and defend the decision

A **postmortem** turns an incident into lasting changes. It's **blameless**: it asks what about the system allowed the failure, not who to blame, because people stop reporting what they did when reports lead to blame. Read the [reference postmortem](../evidence/postmortem.md), written from the reference run, and notice its parts:

- a **timeline** in UTC, every row an observation you can point to in the capture;
- **impact** from the client's side: which operation failed, for how long;
- **causes**, including the uncomfortable ones (the restart itself also briefly interrupted the listener);
- **follow-up actions**, each with what would show it's done, such as an authenticated readiness check before a rollout replaces the active path.

Then read the [ADR](../adr.md), the **architecture decision record** for the design you've been running: terminate mTLS at one gateway and talk to one peer over a private Unix socket, rather than giving every peer its own TLS identity. An ADR records the decision, its context, the alternative and its consequences, so that the next person can tell whether the reasons still hold. Defend it with this module's evidence: which game-day result **supports** the decision, and which one is a **constraint** on it?

## Check it

1. Why would a process-level liveness check ("is `ship-gateway` running?") miss this incident entirely?
2. From your own run, compute time to detect and time to recover. Which part of the window design sets the time to detect?
3. Which game-day result supports the gateway design, and which is a constraint it has to live with?

<details>
<summary>Answers</summary>

1. The gateway process was running and accepting TLS connections the whole time. It answered every request, with 503. Only a client-side check of the full contract sees that the answers are wrong.
2. Subtract the fault time from the alert and clear times. Detection needs the window to fall below 3 of 4 good, so at least two bad attempts at the probe interval (250 ms), plus the gateway's restart. A larger window or interval detects more slowly, but fires less often by accident.
3. Supports: the external probe saw the failure, the saved configuration restored access, and a reader's write stayed forbidden throughout, so one authenticated entry point was enough to detect, contain and recover. Constraint: a single configured upstream is a single point of failure. A missing socket took down all client access while the Raft cluster was healthy, and recovery depended on the saved peer still serving, which wouldn't hold after a leader change.

</details>

This proves the alert, runbook and rollback work for this fault, on this code, as seen by a client, and that the game day fails when failures are hidden. It doesn't cover other faults: a leader change, a slow peer, an expired certificate. Each needs its own drill. The [Ownership tabletop](../../../ownership/README.md) works through this incident as a written exercise, and the Kubernetes shared unit runs rollouts that try to catch it before it reaches clients.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `saved upstream is not a socket` | The saved path is stale too, or its peer is down | Don't force it. Check the peers and find the current leader's socket |
| The alert never fires in the drill | Failed attempts aren't counted, or the window isn't full yet | Count every attempt (lesson 05); wait for the baseline of four |
| The alert fires but never clears | The rollback restored a path whose peer doesn't serve | Check the restored socket with a real read; check the leader |
| `expected the dropped-failure variant to exit 42` | The broken probe passed the drill, so the gate can't see dropped failures | Check that the game day's alert check really depends on failed attempts |
| The gate fails at `gofmt` or `go vet` | Formatting or vet problems in your files | Run `gofmt -w` on the listed files and fix the vet findings |
| Different timestamps from the lesson | Expected | Compare the shape: alert within the window, recovery after rollback, the value read back |

Read more: Google's *Site Reliability Engineering* book, chapter 15, [Postmortem culture](https://sre.google/sre-book/postmortem-culture/), and Michael Nygard, ["Documenting architecture decisions"](https://cognitect.com/blog/2011/11/15/documenting-architecture-decisions).
