# 07 Good neighbours

## The problem

The help desk is ready, and it needs a database. There's one already: Switchyard's. It has two cores, it's hardly busy, and a second one costs money. So somebody puts both into the same PostgreSQL.

That's how it goes almost everywhere. And then one day Switchyard's jobs get stuck for seconds. The team looks at everything they've changed, and they haven't changed anything. It was the search box of a help desk.

If you'll work on systems, you'll get this call. If you'll work on applications, you'll cause it.

## The mental model

- **A database server is shared, even if the tables aren't.** The same cores, the same memory, the same disk, the same number of connections.
- **An open transaction holds more than its own rows.** PostgreSQL keeps old versions of rows for as long as somebody might still want to read them. One forgotten transaction, and nothing in that database can be cleaned up.
- **A limit protects your neighbours. A queue protects you.** A limit says how much one query may take. Only a queue says how many of them there are at once.
- **Waiting is cheap in the right place.** A request that waits in your program costs a few kilobytes. One that waits in the database holds a connection, memory, and a share of the processor.

## The pattern

Give each application its own login, with only the rights that it needs, and with limits on time and connections. Let the expensive things wait in line in front of the database. And measure the neighbour, not only yourself.

## Build it

### Step 1. Somebody moves in

<!-- file: db/migrations/010_neighbour.sql -->
~~~sql
-- Switchyard moves in, because there was a database already. This is a small part of it: a queue of jobs.
CREATE SCHEMA switchyard;
CREATE TABLE switchyard.jobs (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    state text NOT NULL DEFAULT 'queued',
    description text NOT NULL
);
CREATE INDEX jobs_queued ON switchyard.jobs (id) WHERE state = 'queued';
~~~

<!-- file: cmd/neighbour/main.go -->
~~~go
// neighbour is Switchyard's queue, as small as possible: it submits jobs, claims the oldest one, and finishes it.
// Every second it says how long claiming took.
package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"os"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
)

func main() {
	seconds := flag.Int("for", 10, "how many seconds to work")
	flag.Parse()
	ctx := context.Background()
	db, err := pgx.Connect(ctx, os.Getenv("DESK_DB_URL"))
	if err != nil {
		log.Fatal(err)
	}
	defer db.Close(ctx)
	// Without waiting for the disk at every step, so that what you see is what the database has to think about.
	if _, err := db.Exec(ctx, `SET synchronous_commit = off; TRUNCATE switchyard.jobs`); err != nil {
		log.Fatal(err)
	}
	fmt.Println("second   jobs   claim: middle     p99")
	for second := 1; second <= *seconds; second++ {
		var claims []time.Duration
		for end := time.Now().Add(time.Second); time.Now().Before(end); {
			took, err := work(ctx, db)
			if err != nil {
				log.Fatal(err)
			}
			claims = append(claims, took)
		}
		slices.Sort(claims)
		fmt.Printf("%6d %6d %11.2f ms %5.2f ms\n", second, len(claims), ms(claims[len(claims)/2]), ms(claims[len(claims)*99/100]))
	}
}

func ms(d time.Duration) float64 { return float64(d.Microseconds()) / 1000 }

func work(ctx context.Context, db *pgx.Conn) (time.Duration, error) {
	if _, err := db.Exec(ctx, `INSERT INTO switchyard.jobs (description) VALUES ('resize a picture')`); err != nil {
		return 0, err
	}
	start := time.Now()
	var id int64
	err := db.QueryRow(ctx, `
		UPDATE switchyard.jobs SET state = 'running' WHERE id = (
			SELECT id FROM switchyard.jobs WHERE state = 'queued' ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED)
		RETURNING id`).Scan(&id)
	took := time.Since(start)
	if err == nil {
		_, err = db.Exec(ctx, `DELETE FROM switchyard.jobs WHERE id = $1`, id)
	}
	return took, err
}
~~~

It's Switchyard's work in one page: submit a job, claim the oldest one, finish it. `SKIP LOCKED` means that a worker passes over a job that another worker is just claiming, and doesn't wait for it. It prints how long claiming takes, for the middle one and for the slowest one in a hundred.

Your laptop probably has more cores than the servers where such databases live. So give this one two:

<!-- run: ops/lab.sh migrate && docker update --cpus 2 desk-pg && . ./.lab.env && go build -o bin/neighbour ./cmd/neighbour && bin/neighbour -for 4 -->

~~~bash
ops/lab.sh migrate
docker update --cpus 2 desk-pg
. ./.lab.env
go build -o bin/neighbour ./cmd/neighbour
bin/neighbour -for 4
~~~

~~~text
$ ops/lab.sh migrate
desk: 010_neighbour
desk_empty: 010_neighbour
$ docker update --cpus 2 desk-pg
desk-pg
$ . ./.lab.env
$ go build -o bin/neighbour ./cmd/neighbour
$ bin/neighbour -for 4
second   jobs   claim: middle     p99
     1    723        0.46 ms  0.64 ms
     2    716        0.46 ms  0.71 ms
     3    656        0.47 ms  1.02 ms
     4    680        0.49 ms  0.78 ms
~~~

That's how it looks when nobody disturbs it.

### Step 2. Somebody goes for coffee

Bob opens `psql`, begins a transaction, looks at something, and goes for coffee. He holds no lock, and he changes nothing.

<!-- run: . ./.lab.env && { ops/lab.sh sql -c "BEGIN ISOLATION LEVEL REPEATABLE READ" -c "SELECT count(*) AS people FROM people" -c "\! sleep 12" & } && bin/neighbour -for 16 && wait -->

~~~bash
. ./.lab.env
ops/lab.sh sql -c "BEGIN ISOLATION LEVEL REPEATABLE READ" -c "SELECT count(*) AS people FROM people" -c "\! sleep 12" &
bin/neighbour -for 16
wait
~~~

~~~text
$ . ./.lab.env
$ ops/lab.sh sql -c "BEGIN ISOLATION LEVEL REPEATABLE READ" -c "SELECT count(*) AS people FROM people" -c "\! sleep 12" &
$ bin/neighbour -for 16
second   jobs   claim: middle     p99
 people
--------
  20021
(1 row)

     1    564        0.59 ms  1.16 ms
     2    527        0.67 ms  1.14 ms
     3    626        0.60 ms  0.93 ms
     4    555        0.70 ms  1.20 ms
     5    616        0.65 ms  1.01 ms
     6    635        0.66 ms  0.91 ms
     7    620        0.70 ms  0.97 ms
     8    558        0.78 ms  1.29 ms
     9    582        0.77 ms  1.23 ms
    10    554        0.85 ms  1.37 ms
    11    515        0.93 ms  1.62 ms
    12    488        0.99 ms  1.90 ms
    13    622        0.53 ms  1.49 ms
    14    630        0.53 ms  0.95 ms
    15    709        0.48 ms  0.72 ms
    16    657        0.51 ms  0.86 ms
$ wait
~~~

Claiming gets slower with every second, although there's always just one job in the queue. When Bob comes back, it's fast again at once.

Each finished job leaves a dead row behind. Normally, PostgreSQL throws away what nobody can see any more. But Bob's transaction has a picture of the database from before his coffee, and he *could* still ask for those rows. So they stay, and every claim has to step over all of them to find the one that's alive. After twelve seconds, that's thousands. After a long lunch, it would be a million.

Your application does the same if it begins a transaction, and then calls another service, or sends a mail, before the commit.

### Step 3. Eight people search

It's Monday morning, and eight agents search for a word that's in every comment.

<!-- file: cmd/agents/main.go -->
~~~go
// agents lets eight agents search the help desk at the same time, for a word that's in a million comments.
package main

import (
	"bytes"
	"flag"
	"fmt"
	"log"
	"net/http"
	"sync"
	"sync/atomic"
	"time"
)

func main() {
	seconds := flag.Int("for", 8, "how many seconds to search")
	flag.Parse()
	const desk = "http://localhost:8090"
	client := &http.Client{}
	answer, err := client.Post(desk+"/api/session", "application/json", bytes.NewBufferString(`{"email": "agent1@desk.test", "password": "a printer on fire"}`))
	if err != nil || answer.StatusCode != http.StatusCreated {
		log.Fatal("can't log in: ", err, answer)
	}
	session := answer.Cookies()[0]
	var all sync.WaitGroup
	var found, late atomic.Int64
	end := time.Now().Add(time.Duration(*seconds) * time.Second)
	for range 8 {
		all.Go(func() {
			for time.Now().Before(end) {
				r, _ := http.NewRequest("GET", desk+"/api/tickets?q=answer", nil)
				r.Header.Set("Cookie", session.Name+"="+session.Value)
				answer, err := http.DefaultClient.Do(r)
				if err != nil {
					log.Fatal(err)
				}
				answer.Body.Close()
				if answer.StatusCode == http.StatusOK {
					found.Add(1)
				} else {
					late.Add(1)
				}
			}
		})
	}
	all.Wait()
	fmt.Printf("eight agents: %d searches answered, %d took too long\n", found.Load(), late.Load())
}
~~~

<!-- run: . ./.lab.env && echo 'a printer on fire' | go run ./cmd/desk password agent1@desk.test && go build -o bin/desk ./cmd/desk && go build -o bin/agents ./cmd/agents && { bin/desk 2> run/desk.log & } && sleep 1 && { bin/agents -for 7 & } && sleep 1 && bin/neighbour -for 5 && sleep 3 && kill %1 -->

~~~bash
. ./.lab.env
echo 'a printer on fire' | go run ./cmd/desk password agent1@desk.test
go build -o bin/desk ./cmd/desk
go build -o bin/agents ./cmd/agents
bin/desk 2> run/desk.log &
sleep 1
bin/agents -for 7 &
sleep 1
bin/neighbour -for 5
sleep 3
kill %1
~~~

~~~text
$ . ./.lab.env
$ echo 'a printer on fire' | go run ./cmd/desk password agent1@desk.test
$ go build -o bin/desk ./cmd/desk
$ go build -o bin/agents ./cmd/agents
$ bin/desk 2> run/desk.log &
$ sleep 1
$ bin/agents -for 7 &
$ sleep 1
$ bin/neighbour -for 5
second   jobs   claim: middle     p99
     1    155        0.57 ms 79.29 ms
     2    129        0.56 ms 81.19 ms
     3    117        0.58 ms  1.43 ms
     4    114        0.59 ms 80.89 ms
     5    125        0.57 ms 80.38 ms
$ sleep 3
eight agents: 0 searches answered, 32 took too long
$ kill %1
~~~

Compare that with Step 1. Switchyard does about a fifth of its jobs, and the slowest claims take a hundred times longer. It has done nothing wrong.

And now look at the agents. **Not one of them got an answer.** Each search alone takes less than a second. Eight at once share two cores, so none of them is done after two seconds, and all of them are thrown away. The database worked as hard as it could, for nobody. You know this from the crowd in lesson 06.

### Step 4. Limits

The server has used PostgreSQL's superuser until now. That was for the lab. From here on, it has its own login:

<!-- file: db/limits.sql -->
~~~sql
-- The help desk's own login. It can use its tables and nothing else, and it can't take more than its share.
\set ON_ERROR_STOP on
SELECT NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'desk_app') AS new \gset
\if :new
CREATE ROLE desk_app LOGIN;
\endif
ALTER ROLE desk_app PASSWORD :'password' CONNECTION LIMIT 12;
ALTER ROLE desk_app SET statement_timeout = '3s';                   -- one query
ALTER ROLE desk_app SET transaction_timeout = '10s';                -- one transaction, whatever it does
ALTER ROLE desk_app SET idle_in_transaction_session_timeout = '5s'; -- one that does nothing
ALTER ROLE desk_app SET max_parallel_workers_per_gather = 0;        -- one query, one core
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO desk_app;
GRANT SELECT, INSERT ON people, tickets, comments TO desk_app;
GRANT UPDATE (password_hash) ON people TO desk_app;
GRANT UPDATE (state, assignee_id, version, updated_at) ON tickets TO desk_app;
GRANT SELECT, INSERT, DELETE ON sessions TO desk_app;
~~~

Read the grants. If somebody finds a hole in the help desk, they can't delete a person, they can't change who wrote a ticket, and they can't look at Switchyard's jobs. That's not because our code is so good. This login simply can't.

<!-- edit: ops/lab.sh -->
~~~bash
# lab.sh start|migrate|seed|sql|stop: a PostgreSQL for the help desk. Its address goes into .lab.env.
~~~
~~~bash
# lab.sh start|migrate|seed|limits|sql|stop: a PostgreSQL for the help desk. Its address goes into .lab.env.
~~~

<!-- edit: ops/lab.sh -->
~~~bash
sql) shift; sql -d desk "$@" ;;
stop) docker rm -f -v "$name" > /dev/null 2>&1 || true ;;
*) echo "lab.sh start|migrate|seed|sql|stop" >&2; exit 2 ;;
~~~
~~~bash
limits) # gives the server a login of its own, in .app.env
    password=$(openssl rand -hex 16)
    sql -d desk -v password="$password" -f - < db/limits.sql
    (umask 077 && echo "export DESK_DB_URL=\"postgres://desk_app:$password@$(docker port "$name" 5432/tcp)/desk?sslmode=disable\"" > .app.env) ;;
sql) shift; sql -d desk "$@" ;;
stop) docker rm -f -v "$name" > /dev/null 2>&1 || true ;;
*) echo "lab.sh start|migrate|seed|limits|sql|stop" >&2; exit 2 ;;
~~~

<!-- file: .gitignore -->
~~~text
bin/
run/
.lab.env
.app.env
~~~

<!-- edit: cmd/desk/main.go -->
~~~go
	config.ConnConfig.Tracer = meter.Tracer{}
~~~
~~~go
	config.ConnConfig.Tracer = meter.Tracer{}
	config.MaxConns = 10 // the database allows 12: this program, and somebody who has to look at it
~~~

<!-- run: ops/lab.sh limits && { app() { ops/lab.sh sql -U desk_app "$@" 2>&1 | grep -v '^$' || true; }; } && app -c "SELECT count(*) FROM switchyard.jobs" && app -c "DELETE FROM people" && app -c "UPDATE tickets SET customer_id = 1" && app -c "SELECT pg_sleep(5)" && app -c "BEGIN" -c "SELECT 1 AS coffee" -c "\! sleep 7" -c "SELECT 2 AS back" -->

~~~bash
ops/lab.sh limits
app() { ops/lab.sh sql -U desk_app "$@" 2>&1 | grep -v '^$' || true; }
app -c "SELECT count(*) FROM switchyard.jobs"
app -c "DELETE FROM people"
app -c "UPDATE tickets SET customer_id = 1"
app -c "SELECT pg_sleep(5)"
app -c "BEGIN" -c "SELECT 1 AS coffee" -c "\! sleep 7" -c "SELECT 2 AS back"
~~~

~~~text
$ ops/lab.sh limits
$ app() { ops/lab.sh sql -U desk_app "$@" 2>&1 | grep -v '^$' || true; }
$ app -c "SELECT count(*) FROM switchyard.jobs"
ERROR:  permission denied for schema switchyard
LINE 1: SELECT count(*) FROM switchyard.jobs
                             ^
$ app -c "DELETE FROM people"
ERROR:  permission denied for table people
$ app -c "UPDATE tickets SET customer_id = 1"
ERROR:  permission denied for table tickets
$ app -c "SELECT pg_sleep(5)"
ERROR:  canceling statement due to statement timeout
$ app -c "BEGIN" -c "SELECT 1 AS coffee" -c "\! sleep 7" -c "SELECT 2 AS back"
 coffee
--------
      1
(1 row)
FATAL:  terminating connection due to idle-in-transaction timeout
server closed the connection unexpectedly
	This probably means the server terminated abnormally
	before or while processing the request.
connection to server was lost
~~~

The last one is Bob. After five seconds without a question, PostgreSQL ends his connection, and the dead rows can go. It's rude, and it's right: his work can be done again.

Now Monday morning once more, with the new login:

<!-- run: . ./.app.env && go build -o bin/desk ./cmd/desk && { bin/desk 2> run/desk.log & } && sleep 1 && { bin/agents -for 7 & } && sleep 1 && (. ./.lab.env && bin/neighbour -for 5) && sleep 3 && kill %1 -->

~~~bash
. ./.app.env
go build -o bin/desk ./cmd/desk
bin/desk 2> run/desk.log &
sleep 1
bin/agents -for 7 &
sleep 1
(. ./.lab.env && bin/neighbour -for 5)
sleep 3
kill %1
~~~

~~~text
$ . ./.app.env
$ go build -o bin/desk ./cmd/desk
$ bin/desk 2> run/desk.log &
$ sleep 1
$ bin/agents -for 7 &
$ sleep 1
$ (. ./.lab.env && bin/neighbour -for 5)
second   jobs   claim: middle     p99
     1    139        0.53 ms 79.68 ms
     2    184        0.53 ms 74.92 ms
     3    134        0.55 ms 80.36 ms
     4    138        0.59 ms 72.17 ms
     5    131        0.53 ms  0.81 ms
$ sleep 3
eight agents: 0 searches answered, 32 took too long
$ kill %1
~~~

Hardly better. No single query breaks a limit: there are just too many at once. The limits were for Bob, and for mistakes. For this, you need the other tool.

### Step 5. A line in front of the search

<!-- edit: internal/web/web.go -->
~~~go
	guard *guard
~~~
~~~go
	guard *guard
	heavy chan struct{} // who's in here is searching everything
~~~

<!-- edit: internal/web/web.go -->
~~~go
	s := &server{store: store, guard: newGuard()}
~~~
~~~go
	s := &server{store: store, guard: newGuard(), heavy: make(chan struct{}, 1)}
~~~

<!-- edit: internal/web/web.go -->
~~~go
	}
	items, next, err := s.store.Tickets(r.Context(), who, f)
~~~
~~~go
	}
	if f.Words != "" && who.Role == "agent" { // One at a time. The others wait here, where waiting costs nothing.
		select {
		case s.heavy <- struct{}{}:
			defer func() { <-s.heavy }()
		case <-r.Context().Done():
			return r.Context().Err()
		}
	}
	items, next, err := s.store.Tickets(r.Context(), who, f)
~~~

`heavy` is a channel with one place. Whoever searches everything takes it, and the others wait. They wait in Go, where a waiting request costs almost nothing, and not in PostgreSQL. Customers don't have to wait: their search only looks at their own tickets.

<!-- run: set -o pipefail && . ./.lab.env && go vet ./... && go test ./... | grep -v 'no test files' && . ./.app.env && go build -o bin/desk ./cmd/desk && { bin/desk 2> run/desk.log & } && sleep 1 && { bin/agents -for 7 & } && sleep 1 && (. ./.lab.env && bin/neighbour -for 5) && sleep 3 && kill %1 -->

~~~bash
. ./.lab.env
go vet ./...
go test ./... | grep -v 'no test files'
. ./.app.env
go build -o bin/desk ./cmd/desk
bin/desk 2> run/desk.log &
sleep 1
bin/agents -for 7 &
sleep 1
(. ./.lab.env && bin/neighbour -for 5)
sleep 3
kill %1
~~~

~~~text
$ . ./.lab.env
$ go vet ./...
$ go test ./... | grep -v 'no test files'
ok  	desk/internal/desk	(cached)
ok  	desk/internal/password	(cached)
ok  	desk/internal/web	5.501s
ok  	desk/page	(cached)
$ . ./.app.env
$ go build -o bin/desk ./cmd/desk
$ bin/desk 2> run/desk.log &
$ sleep 1
$ bin/agents -for 7 &
$ sleep 1
$ (. ./.lab.env && bin/neighbour -for 5)
second   jobs   claim: middle     p99
     1    632        0.54 ms  0.70 ms
     2    619        0.55 ms  0.79 ms
     3    595        0.58 ms  0.85 ms
     4    609        0.57 ms  0.74 ms
     5    579        0.58 ms  0.88 ms
$ sleep 3
eight agents: 8 searches answered, 25 took too long
$ kill %1
~~~

Switchyard is as fast as if nobody was there. And look at the agents: now some of them *do* get an answer. **You've allowed less, and more gets done.**

Some still give up after two seconds. That's honest: this search is too expensive for eight people at once. What would really help is to make it cheaper. But until somebody has built that, nobody else suffers from it.

## Break it

Does it help to give Switchyard its own *database*, on the same server? Try both problems again. First Bob, with his coffee in the help desk's database:

<!-- run: . ./.lab.env && ops/lab.sh sql -c "CREATE DATABASE switchyard" && ops/lab.sh sql -d switchyard -f - < db/migrations/010_neighbour.sql && { ops/lab.sh sql -c "BEGIN ISOLATION LEVEL REPEATABLE READ" -c "SELECT count(*) AS people FROM people" -c "\! sleep 9" & } && DESK_DB_URL=${DESK_DB_URL/\/desk?/\/switchyard?} bin/neighbour -for 8 && wait -->

~~~bash
. ./.lab.env
ops/lab.sh sql -c "CREATE DATABASE switchyard"
ops/lab.sh sql -d switchyard -f - < db/migrations/010_neighbour.sql
ops/lab.sh sql -c "BEGIN ISOLATION LEVEL REPEATABLE READ" -c "SELECT count(*) AS people FROM people" -c "\! sleep 9" &
DESK_DB_URL=${DESK_DB_URL/\/desk?/\/switchyard?} bin/neighbour -for 8
wait
~~~

~~~text
$ . ./.lab.env
$ ops/lab.sh sql -c "CREATE DATABASE switchyard"
$ ops/lab.sh sql -d switchyard -f - < db/migrations/010_neighbour.sql
$ ops/lab.sh sql -c "BEGIN ISOLATION LEVEL REPEATABLE READ" -c "SELECT count(*) AS people FROM people" -c "\! sleep 9" &
$ DESK_DB_URL=${DESK_DB_URL/\/desk?/\/switchyard?} bin/neighbour -for 8
second   jobs   claim: middle     p99
 people
--------
  20021
(1 row)

     1    740        0.46 ms  0.61 ms
     2    717        0.47 ms  0.63 ms
     3    690        0.49 ms  0.74 ms
     4    723        0.46 ms  0.65 ms
     5    659        0.51 ms  0.70 ms
     6    676        0.49 ms  0.69 ms
     7    722        0.46 ms  0.61 ms
     8    701        0.48 ms  0.62 ms
$ wait
~~~

It does help against Bob. A transaction can only read rows of its own database, so it only keeps those. Now the searches, with the line in front of them taken away again:

<!-- run: . ./.lab.env && { for i in 1 2 3 4 5 6 7 8; do timeout 6 bash -c "while :; do ops/lab.sh sql -c \"SELECT count(*) FROM comments WHERE words @@ to_tsquery('answer')\" > run/out.$i; done" & done; } && sleep 1 && DESK_DB_URL=${DESK_DB_URL/\/desk?/\/switchyard?} bin/neighbour -for 4 && wait -->

~~~bash
. ./.lab.env
for i in 1 2 3 4 5 6 7 8; do timeout 6 bash -c "while :; do ops/lab.sh sql -c \"SELECT count(*) FROM comments WHERE words @@ to_tsquery('answer')\" > run/out.$i; done" & done
sleep 1
DESK_DB_URL=${DESK_DB_URL/\/desk?/\/switchyard?} bin/neighbour -for 4
wait
~~~

~~~text
$ . ./.lab.env
$ for i in 1 2 3 4 5 6 7 8; do timeout 6 bash -c "while :; do ops/lab.sh sql -c \"SELECT count(*) FROM comments WHERE words @@ to_tsquery('answer')\" > run/out.$i; done" & done
$ sleep 1
$ DESK_DB_URL=${DESK_DB_URL/\/desk?/\/switchyard?} bin/neighbour -for 4
second   jobs   claim: middle     p99
     1     34        0.44 ms 99.19 ms
     2     43        0.45 ms 94.12 ms
     3     73        0.37 ms 91.74 ms
     4    100        0.40 ms 88.34 ms
$ wait
~~~

Against that, it doesn't. The cores are the same.

| What goes wrong | A login with limits | A line in front | Its own database | Its own server |
|---|---|---|---|---|
| A forgotten transaction | yes | no | yes | yes |
| Too many heavy queries | no | yes | no | yes |
| All connections are taken | yes | a little | no | yes |
| Somebody reads or deletes what isn't theirs | yes | no | yes | yes |
| The disk is full | no | no | no | yes |

Its own server is the best answer to everything in this table, and it costs money and somebody's evenings. The first two columns cost an afternoon. Do them first.

## The gate

The help desk is complete, except for one wish that no lesson has shown you. [The gate](../gate/README.md) tells you what it is, and it will try to find out what a customer must never know.

When you're done with everything, stop the lab:

<!-- run: ops/lab.sh stop -->

~~~bash
ops/lab.sh stop
~~~

## Check it

1. The application has two copies now, on two machines. What happens to "one search at a time", and to the ten connections per program?
2. Why does `limits.sql` allow 12 connections, although the program uses at most 10?
3. The help desk should send a mail after each answer of an agent. Somebody puts it into `AddComment`, before the commit, "so that both happen or neither". What do you say?

<details><summary>Answers</summary>

1. There can be two at a time, one in each copy, and twenty connections, so the database refuses some of them. Limits in a program are per program. If you need one for all, it has to live where all of them come by: in the database, or in something in front of it.
2. So that somebody can get in and look when all ten are busy. That's exactly when you'll need it.
3. The mail server is slow or away, and the transaction stays open: that's Bob. Also, a mail can't be rolled back. Write a row "this mail has to go out" in the same transaction, and let a worker send it afterwards. That's called an outbox, and you'll build one in [Event streams](../../../../3-tracks/shared-units/event-streams/README.md).

</details>

**Explain it:** How can somebody who only reads slow down a queue? Why did the limits not help against eight searches? Why did more agents get an answer when fewer were allowed to search?

**Read.** Google's SRE book, [*Addressing Cascading Failures*](https://sre.google/sre-book/addressing-cascading-failures/). Look for "queue management" and "retries". You've built small versions of both.
