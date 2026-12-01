# 07 Wire and run the lab

> Shared unit: Tenancy and abuse control · Time: ~4 h · Builds on: 06

## The problem

Every piece works on its own, and every probe so far called the pieces directly. But nothing has yet been through the path a real client takes: get a token over HTTP, send it with a request, have it verified, authorized and budgeted, and read a row through the runtime role over a real database connection.

That path is where wiring mistakes live. A server that reads the database URL for the owner instead of the runtime role. A limiter built without one of the tenants. A token route that's accidentally behind the token check. A server listening on every network interface instead of loopback. None of those show up in a unit test of one piece; they show up when you run the thing.

This lesson builds the command that wires it all together, then drives it with `curl` like a client would.

## The mental model

~~~text
one process: tenant-lab, on 127.0.0.1:8080
  │
  ├─ /token, /jwks.json ──▶ issuer (key "startup", made at launch)
  │                            clients from clients.json
  │
  └─ /jobs, /jobs/{id} ──▶ verifier (trusts the issuer's keys)
                            └─▶ policy ─▶ limiter (local, or Redis) ─▶ store ─▶ PostgreSQL as tenant_api
~~~

The issuer and the API run in one process here, to keep the lab small. In production they'd usually be separate services, and the API would fetch the issuer's JWKS over HTTPS; the code you wrote already keeps them apart, through the JWKS.

## The pattern

**Read every secret and address from configuration, check it at startup, and refuse to start if anything is missing or unsafe.** A server that fails at launch with a clear message is far better than one that starts and then fails, or quietly does the wrong thing, on the first request.

## Build it

### Step 1: Load the provisioned clients

The command lives in `cmd/tenant-lab/main.go`, written in six parts. Create it with the imports and the credentials loader:

<!-- file: cmd/tenant-lab/main.go -->
~~~go
package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"switchyard/tenantlab/internal/api"
	"switchyard/tenantlab/internal/identity"
	"switchyard/tenantlab/internal/jobs"
	"switchyard/tenantlab/internal/quota"
)

func credentials(path string) (map[string]identity.Credential, []string, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, nil, err
	}
	defer file.Close()
	raw, err := io.ReadAll(io.LimitReader(file, 65537))
	if err != nil {
		return nil, nil, err
	}
	var provisioned map[string]struct{ Secret, Tenant, Role string }
	if len(raw) > 65536 || json.Unmarshal(raw, &provisioned) != nil || len(provisioned) == 0 {
		return nil, nil, errors.New("invalid credential file")
	}
	clients := make(map[string]identity.Credential, len(provisioned))
	tenants := make([]string, 0, len(provisioned))
	for id, client := range provisioned {
		principal := identity.Principal{Subject: id, Tenant: client.Tenant, Role: client.Role}
		if !principal.Valid() || len(client.Secret) < 32 || len(client.Secret) > 256 {
			return nil, nil, errors.New("invalid client principal or secret")
		}
		clients[id] = identity.Credential{Secret: sha256.Sum256([]byte(client.Secret)), Principal: principal}
		tenants = append(tenants, client.Tenant)
	}
	return clients, tenants, nil
}
~~~

`credentials` reads a JSON file of clients, shaped like this (step 6 makes one):

~~~json
{"acme-view": {"tenant": "acme", "role": "reader", "secret": "…48 hex characters…"}}
~~~

- It reads at most 64 KB and refuses a larger, malformed or empty file.
- Every client must have a valid principal and a secret of 32–256 characters. One bad entry and nothing starts.
- It keeps only the SHA-256 **hash** of each secret, the form lesson 01's `/token` route compares against.
- It also returns every client's tenant, for the local limiter. (A tenant with two clients appears twice; the limiter's map doesn't mind.)

### Step 2: The issuer and verifier

Append the start of `run`:

<!-- append: cmd/tenant-lab/main.go -->
~~~go
func run(ctx context.Context) error {
	clients, tenants, err := credentials(os.Getenv("TENANT_CREDENTIALS_FILE"))
	if err != nil {
		return err
	}
	const issuerName, audience = "switchyard-lab", "tenant-jobs"
	issuer := identity.NewIssuer(issuerName, audience)
	if err := issuer.Stage("startup"); err != nil {
		return err
	}
	if err := issuer.Activate("startup"); err != nil {
		return err
	}
	keys, err := issuer.JWKS()
	if err != nil {
		return err
	}
	verifier := identity.NewVerifier(issuerName, audience)
	if err := verifier.ReplaceJWKS(keys); err != nil {
		return err
	}
~~~

- The credentials file path comes from `TENANT_CREDENTIALS_FILE`.
- One issuer, named `switchyard-lab`, for the audience `tenant-jobs`. It stages and activates a key called `startup`: a new key pair every launch, kept only in memory.
- The verifier gets the issuer's public JWKS, the same document `/jwks.json` serves, through `ReplaceJWKS`. That's the trust channel, inside one process.

So a restart makes a new key, and every token from before the restart stops verifying. That's acceptable in a lab and wrong in production (lesson 03 explained what real issuers do instead). You'll see it happen in step 10, between two instances.

### Step 3: The database

Append:

<!-- append: cmd/tenant-lab/main.go -->
~~~go
	dsn := os.Getenv("TENANT_DB_URL")
	if dsn == "" {
		return errors.New("TENANT_DB_URL is required")
	}
	db, err := pgxpool.New(ctx, dsn)
	if err != nil {
		return err
	}
	defer db.Close()
	startup, cancel := context.WithTimeout(ctx, 3*time.Second)
	err = db.Ping(startup)
	cancel()
	if err != nil {
		return err
	}
~~~

- `TENANT_DB_URL` is required: no default, so the server can't fall back to some other database.
- `pgxpool.New` builds a connection pool but doesn't connect yet. The `Ping`, with a 3-second limit, connects once now, so a wrong password or a stopped container fails at startup instead of on the first request.
- `defer db.Close()` closes the pool's connections when `run` returns.

### Step 4: The limiter

Append:

<!-- append: cmd/tenant-lab/main.go -->
~~~go
	var limiter quota.Limiter
	switch os.Getenv("TENANT_QUOTA_MODE") {
	case "", "local":
		limiter = quota.NewLocal(tenants, 5, time.Second, time.Now)
	case "redis":
		client, err := quota.OpenRedis(os.Getenv("TENANT_REDIS_URL"))
		if err != nil {
			return err
		}
		defer client.Close()
		limiter = quota.Shared{Client: client, Prefix: "switchyard:tenant-quota:v1:", Burst: 5, Interval: time.Second}
	default:
		return errors.New("choose local or redis quota mode")
	}
~~~

`TENANT_QUOTA_MODE` chooses lesson 05's per-process buckets (`local`, the default) or lesson 06's shared Redis bucket (`redis`, with `TENANT_REDIS_URL`). Either way, each tenant gets a burst of 5 and one more request a second. Any other value refuses to start: a typo like `reddis` must not quietly mean "local".

### Step 5: Listen, serve, and stop cleanly

Append the rest of `run`, and `main`:

<!-- append: cmd/tenant-lab/main.go -->
~~~go
	addr := os.Getenv("TENANT_LAB_ADDR")
	if addr == "" {
		addr = "127.0.0.1:8080"
	}
	host, _, err := net.SplitHostPort(addr)
	if err != nil || host != "127.0.0.1" {
		return errors.New("TENANT_LAB_ADDR must bind to 127.0.0.1")
	}
	listener, err := net.Listen("tcp", addr)
	if err != nil {
		return err
	}
	mux := http.NewServeMux()
	jobRoutes := api.Server{Verify: verifier, Store: jobs.Store{Pool: db}, Quota: limiter, Now: time.Now}.Routes()
	mux.Handle("/jobs", jobRoutes)
	mux.Handle("/jobs/", jobRoutes)
	mux.Handle("/", issuer.Routes(clients, time.Now))
	server := &http.Server{Handler: mux, ReadHeaderTimeout: 2 * time.Second, ReadTimeout: 3 * time.Second,
		WriteTimeout: 4 * time.Second, IdleTimeout: 15 * time.Second, MaxHeaderBytes: 8192}
	log.Printf("tenant lab listening on %s", listener.Addr())
	stopped := make(chan error, 1)
	go func() { stopped <- server.Serve(listener) }()
	select {
	case err := <-stopped:
		return err
	case <-ctx.Done():
		shutdown, stop := context.WithTimeout(context.Background(), 3*time.Second)
		defer stop()
		return server.Shutdown(shutdown)
	}
}
~~~

<!-- append: cmd/tenant-lab/main.go -->
~~~go
func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx); err != nil {
		log.Fatal(err)
	}
}
~~~

- The address comes from `TENANT_LAB_ADDR`, default `127.0.0.1:8080`, and **must** be on `127.0.0.1`. This lab sends client secrets and tokens over plain HTTP, which is only acceptable when nothing leaves your machine. (Core 08's TLS lessons are how you'd carry them across a network.) `0.0.0.0:8080` refuses to start.
- `net.Listen` opens the port before the log line, so the line's address is real. With `127.0.0.1:0`, the system picks a free port and the log says which; the gate uses that.
- The router sends `/jobs` and everything under `/jobs/` to the API, and everything else to the issuer. The token route is therefore **not** behind the token check, as it must be: you can't need a token to get a token.
- The `http.Server` timeouts bound slow clients: 2 s to send headers, 3 s for the whole request, 4 s to write the response, 15 s for an idle keep-alive connection, and 8 KB of headers. Without them, a client that sends one byte a minute holds a connection open for ever.
- `signal.NotifyContext` cancels `ctx` on Ctrl-C or `SIGTERM`. `run` then calls `server.Shutdown`, which stops accepting new connections and lets requests in progress finish, for up to 3 s.
- Any startup error ends in `log.Fatal`: one line saying what's wrong, and exit status 1.

~~~bash
go vet ./... && go build ./...
~~~

<!-- run: go vet ./... && go build ./... -->

### Step 6: Provision three clients

Write `clients.json` with three clients: an Acme writer, an Acme reader and a Blue reader, each with a fresh random secret:

~~~bash
python3 - <<'PY'
import json, os, secrets
os.umask(0o077)
clients = {"acme-write": ("acme", "writer"), "acme-view": ("acme", "reader"), "blue-view": ("blue", "reader")}
with open("clients.json", "x") as f:
    json.dump({n: {"tenant": t, "role": r, "secret": secrets.token_hex(24)} for n, (t, r) in clients.items()}, f, indent=2)
PY
export TENANT_CREDENTIALS_FILE="$PWD/clients.json"
~~~

`os.umask(0o077)` makes the file readable only by you, and mode `"x"` refuses to overwrite an existing one. This file holds secrets, so keep it out of version control: if your directory is a Git repository, add `clients.json` to `.gitignore`.

### Step 7: Give the runtime role a password

Until now you talked to PostgreSQL from inside its container. The server connects over the network, through the published port, so `tenant_api` needs a password. Generate one, set it, and build the connection URL from it:

~~~bash
db_password=$(python3 -c 'import secrets; print(secrets.token_hex(24))')
docker exec -i tenant-pg psql -X -q -U postgres -d tenancy -v ON_ERROR_STOP=1 -v pw="$db_password" <<'SQL'
ALTER ROLE tenant_api PASSWORD :'pw';
SQL
export TENANT_DB_URL="postgres://tenant_api:$db_password@$(docker port tenant-pg 5432/tcp)/tenancy?sslmode=disable"
~~~

- `-v pw=…` passes the password to `psql` as a variable, and `:'pw'` inserts it as a properly quoted string, so the password never appears in the SQL text you typed, or in your shell history.
- The URL logs in as **`tenant_api`**, the restricted role, never as `postgres`.
- `sslmode=disable` is acceptable only because the connection stays on loopback.

### Step 8: Start the server

~~~bash
go build -o bin/tenant-lab ./cmd/tenant-lab
./bin/tenant-lab 2> lab.log &
cut -c21- lab.log
~~~

~~~text
tenant lab listening on 127.0.0.1:8080
~~~

`&` runs the server in the background of this terminal; its log goes to `lab.log`. `cut -c21-` drops the 20-character timestamp at the start of each log line. If the log shows an error instead, the server has exited: check it against the table at the end of this lesson.

### Step 9: Be a client

Two shell helpers make the requests readable. `token` exchanges a client's secret for an access token; `say` makes a request and prints the body and then the status code:

~~~bash
token() {
  local port=${2:-8080} secret
  secret=$(python3 -c 'import json, sys; print(json.load(open("clients.json"))[sys.argv[1]]["secret"])' "$1")
  curl -s -u "$1:$secret" -X POST "http://127.0.0.1:$port/token" |
    python3 -c 'import json, sys; print(json.load(sys.stdin)["access_token"])'
}
say() { curl -s -w '\n→ %{http_code}\n' "$@" | sed '/^$/d'; }
~~~

`curl -u id:secret` sends HTTP Basic authentication, which is what `/token` reads.

First the issuer:

~~~text
$ say http://127.0.0.1:8080/jwks.json
{"keys":[{"kid":"startup","kty":"OKP","crv":"Ed25519","use":"sig","alg":"EdDSA","x":"56SbdIzifpF6XEPdj7Jfn_eRXcOD3hFTMyIGn9b9i1E"}]}
→ 200
$ say -X POST http://127.0.0.1:8080/token
client authentication required
→ 401
$ say -u acme-view:guess -X POST http://127.0.0.1:8080/token
client authentication required
→ 401
$ acme_view=$(token acme-view); echo "${acme_view:0:40}... (${#acme_view} characters)"
eyJhbGciOiJFZERTQSIsImtpZCI6InN0YXJ0dXAi... (324 characters)
~~~

The key set has the one `startup` key. No credentials and a guessed secret both get the same `401`. A real token is 324 characters. Get all three:

~~~bash
acme_view=$(token acme-view); acme_write=$(token acme-write); blue_view=$(token blue-view)
~~~

Now the jobs. The fixtures from lesson 04 are still in the table:

~~~text
$ say -H "Authorization: Bearer $acme_view" http://127.0.0.1:8080/jobs/shared
{"id":"shared","name":"Acme fixture"}
→ 200
$ say -H "Authorization: Bearer $blue_view" http://127.0.0.1:8080/jobs/shared
{"id":"shared","name":"Blue fixture"}
→ 200
$ say -H "Authorization: Bearer $acme_view" http://127.0.0.1:8080/jobs/blue-only
job not found
→ 404
$ say http://127.0.0.1:8080/jobs/shared
authentication required
→ 401
$ say -H "Authorization: Bearer $acme_view" -d '{"id":"demo","name":"Demo job"}' http://127.0.0.1:8080/jobs
permission denied
→ 403
$ say -H "Authorization: Bearer $acme_write" -d '{"id":"demo","name":"Demo job"}' http://127.0.0.1:8080/jobs
→ 201
$ say -H "Authorization: Bearer $acme_view" http://127.0.0.1:8080/jobs/demo
{"id":"demo","name":"Demo job"}
→ 200
$ say -H "Authorization: Bearer $blue_view" http://127.0.0.1:8080/jobs/demo
job not found
→ 404
$ docker exec tenant-pg psql -X -U postgres -d tenancy -c 'SELECT * FROM tenant_lab.jobs ORDER BY tenant, id'
 tenant |    id     |         name
--------+-----------+----------------------
 acme   | demo      | Demo job
 acme   | shared    | Acme fixture
 blue   | blue-only | Blue private fixture
 blue   | shared    | Blue fixture
(4 rows)
~~~

Everything from lessons 01–05, end to end, through a real database:

- Both readers ask for `shared` and get **their own** tenant's row, from the same URL.
- Acme asking for `blue-only` gets `404`, as for a job that doesn't exist.
- No token: `401`. A reader creating: `403`.
- The writer creates `demo`: `201`. Acme's reader can read it; Blue's reader gets `404`.
- The owner's view of the table (as `postgres`, which bypasses the policy) confirms the new row was written as **Acme's**. The tenant came from the writer's token; the request body had no tenant field, and would have been refused if it had.

### Step 10: Spend a budget

Each tenant gets a burst of 5. Wait five seconds so Blue's bucket is full again, then send 7 requests as fast as `curl` can, printing only the status and the `Retry-After` header:

~~~bash
sleep 5
for n in $(seq 7); do
  curl -s -o /dev/null -w "%{http_code} %header{retry-after}\n" \
    -H "Authorization: Bearer $blue_view" http://127.0.0.1:8080/jobs/shared
done
~~~

~~~text
200
200
200
200
200
429 1
429 1
~~~

Five allowed, then `429` with `Retry-After: 1`. That was the **local** limiter: one process, one set of buckets.

Now the problem from lesson 06, for real. Stop the server, and start **two**, both in Redis mode, on ports 8080 and 8081:

~~~bash
kill %1
export TENANT_QUOTA_MODE=redis TENANT_REDIS_URL="redis://$(docker port tenant-redis 6379/tcp)/0"
./bin/tenant-lab 2> lab-a.log &
TENANT_LAB_ADDR=127.0.0.1:8081 ./bin/tenant-lab 2> lab-b.log &
~~~

First, try a token from one instance at the other:

~~~text
$ acme_view=$(token acme-view 8080)
$ say -H "Authorization: Bearer $acme_view" http://127.0.0.1:8081/jobs/shared
authentication required
→ 401
~~~

Refused. Each instance generated its own `startup` key at launch, and neither trusts the other's. That's lesson 03's warning about restarts, made visible: two processes with in-memory keys are two different issuers. (The gate's two instances share one key snapshot for exactly this reason.) So take a token from each, and alternate between the instances, four requests each:

~~~bash
acme_view_b=$(token acme-view 8081)
for n in $(seq 4); do
  curl -s -o /dev/null -w "8080 %{http_code} %header{retry-after}\n" \
    -H "Authorization: Bearer $acme_view" http://127.0.0.1:8080/jobs/shared
  curl -s -o /dev/null -w "8081 %{http_code} %header{retry-after}\n" \
    -H "Authorization: Bearer $acme_view_b" http://127.0.0.1:8081/jobs/shared
done
~~~

~~~text
8080 200
8081 200
8080 200
8081 200
8080 200
8081 429 1
8080 429 1
8081 429 1
~~~

Five allowed **between the two instances**, not five each. Look at what they shared:

~~~bash
docker exec tenant-redis redis-cli --scan --pattern 'switchyard:*'
docker exec tenant-redis redis-cli HGETALL switchyard:tenant-quota:v1:acme
~~~

~~~text
$ docker exec tenant-redis redis-cli --scan --pattern 'switchyard:*'
switchyard:tenant-quota:v1:acme
$ docker exec tenant-redis redis-cli HGETALL switchyard:tenant-quota:v1:acme
tokens
0.155
at
1796139905437
~~~

One key for Acme, holding a fraction of a token (what refilled while the requests ran) and the time, in Redis's milliseconds, it was last updated.

### Step 11: Take Redis away

Freeze the Redis container (`docker pause` stops its processes without stopping the container), time one request, then unfreeze it:

~~~bash
sleep 5
docker pause tenant-redis >/dev/null
curl -s -w "→ %{http_code} in %{time_total} s\n" -H "Authorization: Bearer $acme_view" http://127.0.0.1:8080/jobs/shared
docker unpause tenant-redis >/dev/null
~~~

~~~text
capacity check unavailable
→ 503 in 0.303151 s
~~~

`503` in about 0.3 s: the limiter's deadline, then a refusal, exactly as lesson 06 chose. Now the next request, and the log:

~~~text
$ say -H "Authorization: Bearer $acme_view" http://127.0.0.1:8080/jobs/shared
{"id":"shared","name":"Acme fixture"}
→ 200
$ cut -c21- lab-a.log
tenant lab listening on 127.0.0.1:8080
WARN quota unavailable error="read tcp 127.0.0.1:39512->127.0.0.1:32932: i/o timeout"
~~~

Served normally the moment Redis came back, and the log recorded the cause of the refusal. Nobody had to restart anything.

Stop both servers before the next lesson:

~~~bash
kill %1 %2
~~~

The two lab containers keep running for lesson 08.

## Check it

1. Why is `/token` routed to the issuer *outside* the protected `/jobs` routes?
2. Why does the server refuse to start on `0.0.0.0`?
3. The `Ping` at startup costs a little time. What does it buy?
4. A token from the instance on port 8080 is refused on 8081. Why, and what would a production setup do differently?
5. The `TENANT_QUOTA_MODE` switch has a `default` case that refuses to start. Why not fall back to `local`?
6. Which one environment variable would you change to make every policy from lesson 04 silently stop applying?

<details>
<summary>Answers</summary>

1. A client needs the token route to get a token in the first place. If it were behind the token check, nobody could ever authenticate.
2. Secrets and tokens travel over plain HTTP here. On loopback they never leave the machine; on `0.0.0.0` anyone on the network could read them.
3. A wrong password, host or stopped database fails at startup, with a clear message, instead of every request failing after the server reports it's ready.
4. Each instance generates its own signing key in memory, so each is a different issuer to the other. In production, one issuer (with keys that survive restarts) signs, and every API instance trusts its published JWKS.
5. A typo would then silently run with per-instance buckets, multiplying the limit by the number of instances, with nothing in the logs to say so.
6. `TENANT_DB_URL`: point it at `postgres` instead of `tenant_api`. Superusers bypass row-level security, and every request would still work, because the right rows would still be there, along with everyone else's. Lesson 08's live test checks the role for exactly this reason.

</details>

This shows the whole path works by hand: tokens, roles, tenant rows, a budget shared between instances, and a bounded failure when Redis stops. It doesn't make it **repeatable**: next week, after a change, you'd have to do all of this again and read every line. Lesson 08 turns it into a test and a gate.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `TENANT_DB_URL is required` | Not exported in this terminal | Run step 7 again |
| `failed to connect … password authentication failed for user "tenant_api"` | The password was changed again, or the URL has a different one | Run step 7 again, all three lines |
| `invalid credential file` / `open : no such file or directory` | `TENANT_CREDENTIALS_FILE` unset, or the file isn't valid JSON | Run step 6's `export`; rerun the Python if needed (delete the old file first) |
| `listen tcp 127.0.0.1:8080: bind: address already in use` | An earlier server is still running | `jobs` lists them; `kill %1`, or `pkill -x tenant-lab` |
| `token` prints a Python traceback | The server isn't running, or the client ID is misspelled | Check `lab.log`; the IDs are `acme-write`, `acme-view` and `blue-view` |
| Every request `503 capacity check unavailable` in Redis mode | `TENANT_REDIS_URL` is wrong or Redis is paused | `docker unpause tenant-redis`; export the URL again |

Read more: Go documentation, [`http.Server.Shutdown`](https://pkg.go.dev/net/http#Server.Shutdown), on how a server stops without dropping requests in progress.
