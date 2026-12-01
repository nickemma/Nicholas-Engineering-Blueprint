# Tenancy and abuse control · Evidence

The reference uses Go 1.26.6, `postgres:17`, and `redis:8`. Both live services are disposable and bind to loopback.

- [Gate capture](gate.txt). Token validation and rotation, CLI smoke test, HTTP and RLS checks, Redis quota and outage, and the per-replica quota negative control.
- [Clean lesson replay](replay.txt). A scratch build from the Markdown lessons with the live gate enabled.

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

Findings while building the lessons:

- **After a transaction-local setting ends, `current_setting(…, true)` returns `''`, not NULL.** A fresh session returns NULL; once the setting has been used, it returns an empty string. That is what the policy's `nullif(…, '')` is for.
- **Without the algorithm pin, the HS256 attack was still refused, but only because the key function returns an `ed25519.PublicKey`** (`key is of invalid type: HMAC verify expects []byte`). `alg: none` was stopped by a separate library safety net.
- **A session-level tenant passes every HTTP check.** Each request sets its own tenant first, so only a transaction with no tenant on a reused connection shows the leak.
- **Two lab instances don't accept each other's tokens:** each generates its own signing key at startup.

The extension sample sessions on the exercises page came from a private reference solution, which isn't published. It passes the live gate, and two broken copies (creates spending the read budget, `limit` unchecked) fail its tests.
