# Tenancy and abuse control · Evidence

The reference uses Go 1.26.6, `postgres:17`, and `redis:8`. Both live services are disposable and bind to loopback.

- [Gate capture](gate.txt). Token validation and rotation, CLI smoke test, HTTP and RLS checks, Redis quota and outage, and the per-replica quota negative control.
- [Clean lesson replay](replay.txt). The original live replay and a fresh offline replay through Kubernetes lesson 11 and the tenancy lessons that build on it.

## Lesson captures

[lessons/](lessons/) holds the runs the lessons quote, captured on 2026-12-01 with Go 1.26.6, `postgres:17` and `redis:8`. Each lesson's probes (`peek_test.go` in lessons 01–02, 05 and 06) are removed again in lessons 03 and 08, and the final code is byte-identical to the code the gate checks.

- `l01-peek.txt`, `l01-break.txt`: a token decoded part by part (the request asked for tenant `blue`, the token says `acme`), and the token route answering `503` with a staged but never activated key.
- `l02-peek.txt`: one genuine token accepted and nine refused, each with its reason. `l02-break-aud.txt` and `l02-break-alg.txt`: the same probe without the audience check, and without the algorithm pin.
- `l03-test.txt`, `l03-break.txt`: the boundary and rotation tests, and the rotation with the refresh before activation removed (`unknown key ID`).
- `l04-session.txt`: lesson 04 from a fresh container: the role, the schema, fixtures, scoped reads, refused writes, the superuser bypass, and the session-level `set_config` leak.
- `l05-local.txt`, `l05-peek.txt`, `l05-break.txt`: the local bucket test, the whole HTTP policy against an in-memory store, and the policy with readers allowed to create.
- `l06-session.txt`: a fresh Redis, two limiters sharing one bucket (2 of 16 admitted), a pause failing after 301 ms, and the split-prefix "Break it" (4 of 16).
- `l07-session.txt`: the server run by hand: tokens, jobs, local and shared budgets, a token refused by a second instance, and a Redis pause answered with `503`.
- `l08-break.txt`: the live gate with `set_config(…, false)` in the store; only `database_policy` fails. (The gate's Python traceback is cut to its last line.)

Lessons 09 and 10 were captured on 2026-12-09 on the Kubernetes and delivery unit's own lab, a kind cluster built on 2026-12-06 and restarted three days later, with SPIRE 1.16.0, the SPIFFE CSI driver 0.4.0, go-spiffe 2.10.0 and kind 0.33.0. The lesson code was then replayed from the Markdown and diffed against the captured tree: identical.

- `l09-session.txt`: the voters unable to elect with expired certificates and every voter holding every key; SPIRE installed and the agent attested; the registration entries; the SPIFFE tests; the chart; the voters electing again on SVIDs (term 2615); writer, reader and a refused reader `put`; the agent's attestation record and an SVID through `openssl`; three gateway SVIDs with no restarts.
- `l09-break.txt`: go-spiffe's ready-made server configuration leaving every principal empty; a Pod with the `default` service account getting nothing, then becoming the writer through a namespace-only entry, and keeping it until the agent synced after the delete.
- `l10-session.txt`: the review before; the statements the API runs; the unused Secrets deleted; the API moved to `switchyard_app`; a job run end to end on it; its privileges asked of PostgreSQL; the review after.
- `l10-break.txt`: the fence sequence's grant revoked: a job stuck in `queued`, the worker's bare `internal error`, PostgreSQL's `permission denied for sequence`, and the job completing once the grant was back.

Findings while building the lessons:

- **After a transaction-local setting ends, `current_setting(…, true)` returns `''`, not NULL.** A fresh session returns NULL; once the setting has been used, it returns an empty string. That is what the policy's `nullif(…, '')` is for.
- **Without the algorithm pin, the HS256 attack was still refused, but only because the key function returns an `ed25519.PublicKey`** (`key is of invalid type: HMAC verify expects []byte`). `alg: none` was stopped by a separate library safety net.
- **A session-level tenant passes every HTTP check.** Each request sets its own tenant first, so only a transaction with no tenant on a reused connection shows the leak.
- **Two lab instances don't accept each other's tokens:** each generates its own signing key at startup.
- **The Kubernetes lab broke silently a day after it was built.** Its hand-issued certificates lasted one day; every Pod stayed `Running` and ready while the voters failed thousands of elections.
- **An entry that is too broad hijacks servers, not just clients.** A namespace-only entry for the writer also matched the gateway and bridge containers, and the agent returned it first, so they started presenting `client/writer` and the metadata service went down. The order follows the entry IDs, which are random. The lesson's code asks for one ID with a picker, and the "Break it" then behaves the same for everyone.
- **Deleting an entry isn't revocation.** Straight after the delete the stranger was still issued the cached writer SVID; about 3 s later the agent removed it.
- **`kind load` fails for pulled multi-platform images** (`content digest … not found`): Docker keeps one platform, kind imports all. The node pulls the SPIRE images itself.
- **Removing the CSI driver before the Pods that use it strands them** in `Terminating`/`Error` until it's back; and **`helm rollback` from `spire` to `files` left `serviceAccount: metadata`** on the StatefulSet.
- **The table statistics said `DELETE` was never used, and the code needs it** on `submission_keys`; and they can't show sequences at all, which is the lesson 10 "Break it".

The extension sample sessions on the exercises page came from a private reference solution, which isn't published. It passes the live gate, and two broken copies (creates spending the read budget, `limit` unchecked) fail its tests.
