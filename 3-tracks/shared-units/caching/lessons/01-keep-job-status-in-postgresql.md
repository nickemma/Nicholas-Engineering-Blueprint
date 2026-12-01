# 01 Keep job status in PostgreSQL

> Shared unit: Caching · Time: ~2 h · Builds on: 00

## The problem

Before you add a cache, you need two things it can't give you.

The first is the **truth**. A cache holds copies; somewhere there has to be the one place the real value lives, the **source of truth**, or **origin**. Here that's PostgreSQL. If Redis lost every key tomorrow, nothing would be lost, only slower.

The second is a way to tell **which** copy you're looking at. A job's status goes from `queued` to `running` to `done`. If a read returns `running`, is that the current state, or a copy from before it finished? With the status alone you can't tell. So every committed change gets a number, a **revision**, that only goes up. A copy with a lower revision than the database's is stale, and tests can prove it.

This lesson builds that origin: one row per job, with a revision that increases even when many writers change the same job at once.

## The mental model

~~~text
reader → PostgreSQL → {id, state, revision}
writer → PostgreSQL → revision + 1, in one statement
~~~

## The pattern

**Keep one authoritative row per job, and advance its revision atomically on every write.** "Atomically" matters: the read of the old revision and the write of the new one must be one statement, or two concurrent writers can both read 5 and both write 6.

## Build it

### Step 1: Start the module and pin the clients

This unit uses three libraries: **pgx** for PostgreSQL, as in Core 03; **go-redis** for Redis, from lesson 02; and Go's **singleflight** package, from lesson 03. Create `go.mod`:

<!-- file: go.mod -->
~~~text
module switchyard/caching

go 1.26.6

require (
	github.com/jackc/pgx/v5 v5.11.0
	github.com/redis/go-redis/v9 v9.22.0
	golang.org/x/sync v0.23.0
)

require (
	github.com/cespare/xxhash/v2 v2.3.0 // indirect
	github.com/jackc/pgpassfile v1.0.0 // indirect
	github.com/jackc/pgservicefile v0.0.0-20240606120523-5a60cdf6a761 // indirect
	github.com/jackc/puddle/v2 v2.2.2 // indirect
	go.uber.org/atomic v1.11.0 // indirect
	golang.org/x/sys v0.48.0 // indirect
	golang.org/x/text v0.29.0 // indirect
)
~~~

And the checksums, so your build fetches exactly what the lessons used. Create `go.sum`:

<!-- file: go.sum -->
~~~text
github.com/bsm/ginkgo/v2 v2.12.0 h1:Ny8MWAHyOepLGlLKYmXG4IEkioBysk6GpaRTLC8zwWs=
github.com/bsm/ginkgo/v2 v2.12.0/go.mod h1:SwYbGRRDovPVboqFv0tPTcG1sN61LM1Z4ARdbAV9g4c=
github.com/bsm/gomega v1.27.10 h1:yeMWxP2pV2fG3FgAODIY8EiRE3dy0aeFYt4l7wh6yKA=
github.com/bsm/gomega v1.27.10/go.mod h1:JyEr/xRbxbtgWNi8tIEVPUYZ5Dzef52k01W3YH0H+O0=
github.com/cespare/xxhash/v2 v2.3.0 h1:UL815xU9SqsFlibzuggzjXhog7bL6oX9BbNZnL2UFvs=
github.com/cespare/xxhash/v2 v2.3.0/go.mod h1:VGX0DQ3Q6kWi7AoAeZDth3/j3BFtOZR5XLFGgcrjCOs=
github.com/davecgh/go-spew v1.1.0/go.mod h1:J7Y8YcW2NihsgmVo/mv3lAwl/skON4iLHjSsI+c5H38=
github.com/davecgh/go-spew v1.1.1 h1:vj9j/u1bqnvCEfJOwUhtlOARqs3+rkHYY13jYWTU97c=
github.com/davecgh/go-spew v1.1.1/go.mod h1:J7Y8YcW2NihsgmVo/mv3lAwl/skON4iLHjSsI+c5H38=
github.com/jackc/pgpassfile v1.0.0 h1:/6Hmqy13Ss2zCq62VdNG8tM1wchn8zjSGOBJ6icpsIM=
github.com/jackc/pgpassfile v1.0.0/go.mod h1:CEx0iS5ambNFdcRtxPj5JhEz+xB6uRky5eyVu/W2HEg=
github.com/jackc/pgservicefile v0.0.0-20240606120523-5a60cdf6a761 h1:iCEnooe7UlwOQYpKFhBabPMi4aNAfoODPEFNiAnClxo=
github.com/jackc/pgservicefile v0.0.0-20240606120523-5a60cdf6a761/go.mod h1:5TJZWKEWniPve33vlWYSoGYefn3gLQRzjfDlhSJ9ZKM=
github.com/jackc/pgx/v5 v5.11.0 h1:IzBBtyK9AHqf98cctWFifYSci2hgQR/cd56wB4p+ogg=
github.com/jackc/pgx/v5 v5.11.0/go.mod h1:mal1tBGAFfLHvZzaYh77YS/eC6IX9OWbRV1QIIM0Jn4=
github.com/jackc/puddle/v2 v2.2.2 h1:PR8nw+E/1w0GLuRFSmiioY6UooMp6KJv0/61nB7icHo=
github.com/jackc/puddle/v2 v2.2.2/go.mod h1:vriiEXHvEE654aYKXXjOvZM39qJ0q+azkZFrfEOc3H4=
github.com/klauspost/cpuid/v2 v2.2.10 h1:tBs3QSyvjDyFTq3uoc/9xFpCuOsJQFNPiAhYdw2skhE=
github.com/klauspost/cpuid/v2 v2.2.10/go.mod h1:hqwkgyIinND0mEev00jJYCxPNVRVXFQeu1XKlok6oO0=
github.com/pmezard/go-difflib v1.0.0 h1:4DBwDE0NGyQoBHbLQYPwSUPoCMWR5BEzIk/f1lZbAQM=
github.com/pmezard/go-difflib v1.0.0/go.mod h1:iKH77koFhYxTK1pcRnkKkqfTogsbg7gZNVY4sRDYZ/4=
github.com/redis/go-redis/v9 v9.22.0 h1:laDvpYXTJtZLloinw1fA5Kqd6HAEH2XKxOkG/PDq2F0=
github.com/redis/go-redis/v9 v9.22.0/go.mod h1:y2g0Wj8rQvuK0ELM+oxSudcLtC09JScs98I/X9gRWY4=
github.com/stretchr/objx v0.1.0/go.mod h1:HFkY916IF+rwdDfMAkV7OtwuqBVzrE8GR6GFx+wExME=
github.com/stretchr/testify v1.3.0/go.mod h1:M5WIy9Dh21IEIfnGCwXGc5bZfKNJtfHm1UVUgZn+9EI=
github.com/stretchr/testify v1.7.0/go.mod h1:6Fq8oRcR53rry900zMqJjRRixrwX3KX962/h/Wwjteg=
github.com/stretchr/testify v1.11.1 h1:7s2iGBzp5EwR7/aIZr8ao5+dra3wiQyKjjFuvgVKu7U=
github.com/stretchr/testify v1.11.1/go.mod h1:wZwfW3scLgRK+23gO65QZefKpKQRnfz6sD981Nm4B6U=
github.com/zeebo/xxh3 v1.1.0 h1:s7DLGDK45Dyfg7++yxI0khrfwq9661w9EN78eP/UZVs=
github.com/zeebo/xxh3 v1.1.0/go.mod h1:IisAie1LELR4xhVinxWS5+zf1lA4p0MW4T+w+W07F5s=
go.uber.org/atomic v1.11.0 h1:ZvwS0R+56ePWxUNi+Atn9dWONBPp/AUETXlHW0DxSjE=
go.uber.org/atomic v1.11.0/go.mod h1:LUxbIzbOniOlMKjJjyPfpl4v+PKK2cNJn91OQbhoJI0=
golang.org/x/sync v0.23.0 h1:KameEIfc1IkluZyXWLn39Wd4tURc6GbCiISGiZm2bQk=
golang.org/x/sync v0.23.0/go.mod h1:sUUOizhqBxiL6pEWpqNLUiaJn1ShEbZ6BBqskPbjZm0=
golang.org/x/sys v0.48.0 h1:bbX/i/6MgT9BVLM9RT1thmxL04yeTAhbEz4SyadbXoo=
golang.org/x/sys v0.48.0/go.mod h1:hNLxWAXmnKAxqDtdwIYC4bM9oQPEecfsnNMuSxOs3og=
golang.org/x/text v0.29.0 h1:1neNs90w9YzJ9BocxfsQNHKuAT4pkghyXc4nhZ6sJvk=
golang.org/x/text v0.29.0/go.mod h1:7MhJOA9CD2qZyOKYazxdYMF85OwPdEr9jTtBpO7ydH4=
gopkg.in/check.v1 v0.0.0-20161208181325-20d25e280405/go.mod h1:Co6ibVJAznAaIkqp8huTwlJQCZ016jof/cbN4VW5Yz0=
gopkg.in/yaml.v3 v3.0.0-20200313102051-9f266ea9e77c/go.mod h1:K4uyk7z7BCEPqu6E+C64Yfv1cQ7kz7rIZviUmN+EgEM=
gopkg.in/yaml.v3 v3.0.1 h1:fxVm/GzAzEWqLHuvctI91KS9hhNmmWOoWu0XTYJS7CA=
gopkg.in/yaml.v3 v3.0.1/go.mod h1:K4uyk7z7BCEPqu6E+C64Yfv1cQ7kz7rIZviUmN+EgEM=
~~~

### Step 2: The job store

Create `internal/jobs/postgres.go`:

<!-- file: internal/jobs/postgres.go -->
~~~go
package jobs

import (
	"context"
	"regexp"

	"github.com/jackc/pgx/v5/pgxpool"
)

var idPattern = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9-]{0,79}$`)

func ValidID(id string) bool { return idPattern.MatchString(id) }

func ValidState(state string) bool {
	return state == "queued" || state == "running" || state == "done"
}

type Job struct {
	ID       string `json:"id"`
	State    string `json:"state"`
	Revision int64  `json:"revision"`
}

type Postgres struct {
	DB *pgxpool.Pool
}

func (p Postgres) Init(ctx context.Context) error {
	_, err := p.DB.Exec(ctx, `CREATE TABLE IF NOT EXISTS cache_lab_jobs (
		id text PRIMARY KEY,
		state text NOT NULL CHECK (state IN ('queued', 'running', 'done')),
		revision bigint NOT NULL CHECK (revision > 0)
	)`)
	return err
}

func (p Postgres) Load(ctx context.Context, id string) (Job, error) {
	var job Job
	err := p.DB.QueryRow(ctx, `SELECT id, state, revision FROM cache_lab_jobs
		WHERE id = $1`, id).Scan(&job.ID, &job.State, &job.Revision)
	return job, err
}

func (p Postgres) Save(ctx context.Context, id, state string) (Job, error) {
	job := Job{ID: id, State: state}
	err := p.DB.QueryRow(ctx, `INSERT INTO cache_lab_jobs (id, state, revision)
	VALUES ($1, $2, 1) ON CONFLICT (id) DO UPDATE
	SET state = EXCLUDED.state, revision = cache_lab_jobs.revision + 1
	RETURNING revision`, id, state).Scan(&job.Revision)
	return job, err
}
~~~

- `ValidID` and `ValidState` are the rules for input: an ID of up to 80 letters, digits and dashes, and one of three states. The cache uses them in lesson 02, so bad input is refused before it reaches either store.
- `Job` is the whole row, with JSON tags. The cache will store this exact JSON.
- `Postgres` wraps a connection pool. Its three methods are the only way the rest of the code touches the table.
- `Init` creates the table. The `CHECK` constraints mean PostgreSQL itself refuses an unknown state or a revision below 1, whatever the Go code does.
- `Load` reads one job. If there's no such job, `Scan` returns `pgx.ErrNoRows`.
- `Save` is the atomic write: an `INSERT ... ON CONFLICT (id) DO UPDATE`, often called an **upsert**. A new job is inserted with revision 1. An existing job has its state replaced and its revision set to `cache_lab_jobs.revision + 1`, the value **in the row**, computed by PostgreSQL inside the statement. `RETURNING revision` hands back the revision this write produced.

### Step 3: A command to drive it

The command grows in lesson 02. This first version talks to PostgreSQL directly. Create `cmd/jobs/main.go`:

<!-- file: cmd/jobs/main.go -->
~~~go
package main

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"os"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"switchyard/caching/internal/jobs"
)

func run(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return errors.New("choose init, get ID, or set ID STATE")
	}
	dsn := os.Getenv("CACHE_DATABASE_URL")
	if dsn == "" {
		return errors.New("CACHE_DATABASE_URL is required")
	}
	db, err := pgxpool.New(ctx, dsn)
	if err != nil {
		return err
	}
	defer db.Close()
	origin := jobs.Postgres{DB: db}
	if args[0] == "init" && len(args) == 1 {
		return origin.Init(ctx)
	}
	if !(args[0] == "get" && len(args) == 2 || args[0] == "set" && len(args) == 3) {
		return errors.New("choose init, get ID, or set ID STATE")
	}
	var job jobs.Job
	if args[0] == "get" {
		job, err = origin.Load(ctx, args[1])
	} else {
		job, err = origin.Save(ctx, args[1], args[2])
	}
	if err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(job)
}

func main() {
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	if err := run(ctx, os.Args[1:]); err != nil {
		log.Fatal(err)
	}
}
~~~

- `init` creates the table; `get ID` loads a job; `set ID STATE` saves one. Each prints the job as JSON.
- The database address comes from `CACHE_DATABASE_URL`. `main` gives the whole command a 4-second deadline and turns an error into `log.Fatal`, which prints it and exits 1.

~~~bash
go vet ./... && go test -race -count=1 ./...
~~~

<!-- run: go vet ./... && go test -race -count=1 ./... -->

There are no tests yet, so `go test` reports `[no test files]` for each package. That's expected.

### Step 4: Read and write

Start PostgreSQL on a random loopback port and point the command at it:

~~~bash
docker run -d --name lab-pg -p 127.0.0.1::5432 -e POSTGRES_PASSWORD=lab -e POSTGRES_DB=caching postgres:17
until docker exec lab-pg pg_isready -h 127.0.0.1 -d caching; do sleep 1; done
export CACHE_DATABASE_URL="postgres://postgres:lab@$(docker port lab-pg 5432/tcp)/caching?sslmode=disable"
go build -o jobs ./cmd/jobs
./jobs init
./jobs set job-1 queued
./jobs set job-1 running
./jobs get job-1
~~~

~~~text
{"id":"job-1","state":"queued","revision":1}
{"id":"job-1","state":"running","revision":2}
{"id":"job-1","state":"running","revision":2}
~~~

The first `set` inserted the job at revision 1, the second advanced it to 2, and `get` reads back what's committed. Now the failures:

~~~bash
./jobs get nope; echo "exit $?"
./jobs set job-1 paused; echo "exit $?"
~~~

~~~text
no rows in result set
exit 1
ERROR: new row for relation "cache_lab_jobs" violates check constraint "cache_lab_jobs_state_check" (SQLSTATE 23514)
exit 1
~~~

(Log timestamps trimmed, here and below.) A missing job is an error, not an empty job, and an unknown state is refused by the table's `CHECK` constraint. Lesson 02's code checks the state before it reaches the database, but the constraint stays as the last line of defence.

### Step 5: Twenty writers at once

Start 20 `set` commands in the background for the same new job, wait for all of them, then read it:

~~~bash
for i in $(seq 20); do ./jobs set job-2 running > /dev/null & done; wait; ./jobs get job-2
~~~

~~~text
{"id":"job-2","state":"running","revision":20}
~~~

Twenty separate processes, racing, and the revision is exactly 20: every write got its own number. PostgreSQL serialised the upserts on that one row, and each computed `revision + 1` from the value the previous one left. Leave `lab-pg` running for lesson 02.

## Check it

1. Why does the job need a revision, when it already has a state?
2. Suppose `Save` first ran `SELECT revision` and then a separate `UPDATE ... SET revision = $old + 1`. What could the 20-writer test show instead of 20?
3. Lesson 02's code validates the state before saving. Why keep the `CHECK` constraint too?

<details>
<summary>Answers</summary>

1. States repeat: a job can be `running` now and `running` after a restart. A revision only increases, so comparing two copies' revisions tells you which is newer. The tests in lesson 04 use it to tell a stale copy from a fresh one.
2. Fewer than 20. Two writers can both read the same old revision and both write the same new one, so updates are lost. The single upsert computes the new revision from the row inside one statement, so that can't happen.
3. The database is the one thing every writer goes through: this command, a migration, a person with `psql`, a future service. A constraint holds for all of them. The Go check gives a nicer error sooner, and the constraint guarantees the rule.

</details>

This proves the origin stores one row per job, refuses bad states, and gives every write its own revision, even under concurrency. It doesn't cache anything yet: every read is a database read. Lesson 02 changes that.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `CACHE_DATABASE_URL is required` | The variable isn't set in this shell | Run the `export` line again |
| `relation "cache_lab_jobs" does not exist` | You haven't run `init` | `./jobs init` |
| `failed to connect ... connection refused` | PostgreSQL isn't ready, or the container was removed | Wait for `pg_isready`, or start it again and re-export the URL (the port changes) |
| The 20-writer test shows less than 20 | `Save` doesn't compute the revision in one statement | Use the upsert with `revision = cache_lab_jobs.revision + 1` |

Read more: PostgreSQL documentation, [`INSERT ... ON CONFLICT`](https://www.postgresql.org/docs/17/sql-insert.html#SQL-ON-CONFLICT).
