# 06 Break it as real apps break

## The problem

The help desk works. All tests pass, and it's fast on your laptop. Two weeks later somebody calls: "It's slow." Not always, and not for everybody.

You can't see it. Every test is green, because no test asks what an answer *costs*. In this lesson you'll build five faults that real applications have, one after the other. For each one you'll do the same four things: see the symptom, find the cause, repair it, and write a test that keeps it away.

## The mental model

- **A request has a price.** So many questions to the database, so many blocks read, so many bytes sent. Time is only what comes out at the end, and it's different on every machine.
- **Each question to the database is a journey.** On your laptop it takes 0.1 ms. In a data centre, it's 0.5 to 1 ms. A hundred journeys are a tenth of a second, in which nobody does anything.
- **Data grows, and code doesn't.** What reads "all of them" is fine until there are many.
- **When something is slow, people try again.** And programs, too. So a slow system gets more work than a fast one.

## The pattern

Let every request say what it has cost, always, also in production. Look for the most expensive one. Then turn the price into a test: at most so many queries, so many blocks, so many bytes. These numbers are the same on every computer.

## Build it

### Step 1. Every request says what it cost

`pgx` tells you about every query, if you want. The counter travels in the request's context.

<!-- file: internal/meter/meter.go -->
~~~go
// Package meter counts what one request asks of the database.
package meter

import (
	"context"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
)

type Cost struct {
	mu      sync.Mutex
	queries int
	time    time.Duration
}

func (c *Cost) Get() (queries int, time time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.queries, c.time
}

type costKey struct{}
type startKey struct{}

// With gives a context whose queries are counted.
func With(ctx context.Context) (context.Context, *Cost) {
	c := &Cost{}
	return context.WithValue(ctx, costKey{}, c), c
}

// A Tracer is told by pgx about every query, before and after.
type Tracer struct{}

func (Tracer) TraceQueryStart(ctx context.Context, _ *pgx.Conn, _ pgx.TraceQueryStartData) context.Context {
	return context.WithValue(ctx, startKey{}, time.Now())
}

func (Tracer) TraceQueryEnd(ctx context.Context, _ *pgx.Conn, _ pgx.TraceQueryEndData) {
	c, counted := ctx.Value(costKey{}).(*Cost)
	start, known := ctx.Value(startKey{}).(time.Time)
	if !counted || !known {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.queries++
	c.time += time.Since(start)
}
~~~

<!-- file: internal/web/report.go -->
~~~go
package web

import (
	"context"
	"log"
	"net/http"
	"time"

	"desk/internal/meter"
)

// A Report says what one request has cost.
type Report struct {
	Route    string
	Status   int
	Bytes    int
	Queries  int
	DB, Took time.Duration
}

func Log(r Report) {
	log.Printf("%-32s %d %7d bytes %4d queries %8s db %8s", r.Route, r.Status, r.Bytes, r.Queries, r.DB.Round(10*time.Microsecond), r.Took.Round(10*time.Microsecond))
}

type counter struct {
	http.ResponseWriter
	status, bytes int
}

func (c *counter) WriteHeader(status int) {
	c.status = status
	c.ResponseWriter.WriteHeader(status)
}

func (c *counter) Write(b []byte) (int, error) {
	n, err := c.ResponseWriter.Write(b)
	c.bytes += n
	return n, err
}

// measured gives a request two seconds, and reports what it did with them.
func measured(route string, next http.HandlerFunc, report func(Report)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
		defer cancel()
		ctx, cost := meter.With(ctx)
		c := &counter{w, http.StatusOK, 0}
		next(c, r.WithContext(ctx))
		queries, db := cost.Get()
		report(Report{route, c.status, c.bytes, queries, db, time.Since(start)})
	}
}
~~~

<!-- edit: internal/web/web.go -->
~~~go
import (
~~~
~~~go
import (
	"context"
~~~

<!-- edit: internal/web/web.go -->
~~~go
func New(store *desk.Store) http.Handler {
~~~
~~~go
// New builds the help desk. It calls report after every request to the API.
func New(store *desk.Store, report func(Report)) http.Handler {
~~~

<!-- edit: internal/web/web.go -->
~~~go
		mux.HandleFunc(route.pattern, func(w http.ResponseWriter, r *http.Request) {
~~~
~~~go
		mux.HandleFunc(route.pattern, measured(route.pattern, func(w http.ResponseWriter, r *http.Request) {
~~~

<!-- edit: internal/web/web.go -->
~~~go
		})
~~~
~~~go
		}, report))
~~~

<!-- edit: internal/web/web.go -->
~~~go
	desk.ErrNotFound: 404, desk.ErrTaken: 409, desk.ErrStale: 409, desk.ErrKey: 409, errTooMany: 429,
~~~
~~~go
	desk.ErrNotFound: 404, desk.ErrTaken: 409, desk.ErrStale: 409, desk.ErrKey: 409, errTooMany: 429,
	context.DeadlineExceeded: 504,
~~~

<!-- edit: internal/web/web.go -->
~~~go
	text := err.Error()
~~~
~~~go
	text := err.Error()
	if status == http.StatusGatewayTimeout {
		text = "that took too long, please ask for something smaller"
	}
~~~

<!-- edit: cmd/desk/main.go -->
~~~go
	"desk/internal/desk"
~~~
~~~go
	"desk/internal/desk"
	"desk/internal/meter"
~~~

<!-- edit: cmd/desk/main.go -->
~~~go
	pool, err := pgxpool.New(ctx, os.Getenv("DESK_DB_URL"))
~~~
~~~go
	config, err := pgxpool.ParseConfig(os.Getenv("DESK_DB_URL"))
	if err != nil {
		log.Fatal(err)
	}
	config.ConnConfig.Tracer = meter.Tracer{}
	pool, err := pgxpool.NewWithConfig(ctx, config)
~~~

<!-- edit: cmd/desk/main.go -->
~~~go
		Addr: "127.0.0.1:8090", Handler: web.New(store),
~~~
~~~go
		Addr: "127.0.0.1:8090", Handler: web.New(store, web.Log),
~~~

`measured` also gives each request two seconds. After that, its context ends, `pgx` tells PostgreSQL to stop, and the caller gets a 504. A page that has taken two seconds has lost its reader anyway.

The tests get the same reports:

<!-- edit: internal/testdb/testdb.go -->
~~~go
	"testing"
~~~
~~~go
	"testing"

	"desk/internal/meter"
~~~

<!-- edit: internal/testdb/testdb.go -->
~~~go
	config.ConnConfig.Database = name
~~~
~~~go
	config.ConnConfig.Database = name
	config.ConnConfig.Tracer = meter.Tracer{}
~~~

<!-- edit: internal/web/web_test.go -->
~~~go
	"net/url"
~~~
~~~go
	"net/url"
	"sync"
~~~

<!-- edit: internal/web/web_test.go -->
~~~go
	store *desk.Store
~~~
~~~go
	store *desk.Store

	mu   sync.Mutex
	last Report
}

// cost makes a request and says what it cost.
func (b *browser) cost(method, path string, in any) Report {
	b.site.t.Helper()
	b.want(200, method, path, in)
	b.site.mu.Lock()
	defer b.site.mu.Unlock()
	return b.site.last
~~~

<!-- edit: internal/web/web_test.go -->
~~~go
	s := &site{httptest.NewTLSServer(New(store)), t, pool, store} // with TLS, or else the cookie stays at home
~~~
~~~go
	s := &site{t: t, pool: pool, store: store}
	s.Server = httptest.NewTLSServer(New(store, func(r Report) { // with TLS, or else the cookie stays at home
		s.mu.Lock()
		defer s.mu.Unlock()
		s.last = r
	}))
~~~

### Step 2. A hundred questions where one is enough

The agents have a wish: the list should show the customer's *name*, and how many comments there are. Write it as you'd say it: "for each ticket, look up the name, and count the comments".

<!-- edit: internal/desk/list.go -->
~~~go
	UpdatedAt time.Time `json:"updatedAt"`
}
~~~
~~~go
	UpdatedAt time.Time `json:"updatedAt"`
	Name      string    `json:"name"` // the customer's
	Comments  int       `json:"comments"`
}
~~~

<!-- edit: internal/desk/list.go -->
~~~go
		SELECT t.id, t.title, t.state, t.customer_id, coalesce(t.assignee_id, 0), t.updated_at
		FROM tickets t WHERE `+strings.Join(where, " AND ")+`
~~~
~~~go
		SELECT t.id, t.title, t.state, t.customer_id, coalesce(t.assignee_id, 0), t.updated_at, '', 0
		FROM tickets t WHERE `+strings.Join(where, " AND ")+`
~~~

<!-- edit: internal/desk/list.go -->
~~~go
	if len(items) <= pageSize { // One more than a page was asked for, only to see whether there is more.
~~~
~~~go
	for i := range items {
		if err := s.pool.QueryRow(ctx, `SELECT name FROM people WHERE id = $1`, items[i].Customer).Scan(&items[i].Name); err != nil {
			return nil, "", err
		}
		if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM comments WHERE ticket_id = $1`, items[i].ID).Scan(&items[i].Comments); err != nil {
			return nil, "", err
		}
	}
	if len(items) <= pageSize { // One more than a page was asked for, only to see whether there is more.
~~~

There's nothing wrong with this code. It's clear, and every query is fast. A small script makes one request and shows the report:

<!-- file: ops/ask.sh -->
~~~bash
#!/usr/bin/env bash
# ask.sh AGENT PATH...: starts the help desk, asks as this agent, and shows what each request has cost.
set -euo pipefail
cd "$(dirname "$0")/.."
. "${ENV_FILE:-./.lab.env}"
agent=$1@desk.test; shift
go build -o bin/desk ./cmd/desk
(. ./.lab.env && echo 'a printer on fire' | bin/desk password "$agent")
bin/desk 2> run/desk.log & server=$!
trap 'kill $server' EXIT
sleep 1
curl -sf -o run/out -c run/asker -d "{\"email\": \"$agent\", \"password\": \"a printer on fire\"}" localhost:8090/api/session
for path in "$@"; do curl -s -o run/out -b run/asker "localhost:8090$path"; done
sleep 0.2
grep 'GET /api/tickets' run/desk.log | cut -d' ' -f3-
~~~

<!-- run: go vet ./... && chmod +x ops/ask.sh && ops/ask.sh agent1 /api/tickets /api/tickets /api/tickets -->

~~~bash
go vet ./...
chmod +x ops/ask.sh
ops/ask.sh agent1 /api/tickets /api/tickets /api/tickets
~~~

~~~text
$ go vet ./...
$ chmod +x ops/ask.sh
$ ops/ask.sh agent1 /api/tickets /api/tickets /api/tickets
GET /api/tickets                 200    8939 bytes  104 queries  76.28ms db  77.24ms
GET /api/tickets                 200    8939 bytes  104 queries  49.67ms db  50.33ms
GET /api/tickets                 200    8939 bytes  104 queries  49.69ms db  50.42ms
~~~

There it is: more than a hundred queries for one page. That's called **N+1**: one query for the list, and then N more for its rows. On your laptop it's a few milliseconds, because the database is next door. In a data centre, each of these questions travels for half a millisecond or more, one after the other. Then this page takes 50 to 100 ms longer, and no single query is slow. If you look for "slow queries", you'll never find it.

Ask once:

<!-- edit: internal/desk/list.go -->
~~~go
		SELECT t.id, t.title, t.state, t.customer_id, coalesce(t.assignee_id, 0), t.updated_at, '', 0
		FROM tickets t WHERE `+strings.Join(where, " AND ")+`
~~~
~~~go
		SELECT t.id, t.title, t.state, t.customer_id, coalesce(t.assignee_id, 0), t.updated_at,
			p.name, (SELECT count(*) FROM comments c WHERE c.ticket_id = t.id)
		FROM tickets t JOIN people p ON p.id = t.customer_id WHERE `+strings.Join(where, " AND ")+`
~~~

<!-- edit: internal/desk/list.go -->
~~~go
	for i := range items {
		if err := s.pool.QueryRow(ctx, `SELECT name FROM people WHERE id = $1`, items[i].Customer).Scan(&items[i].Name); err != nil {
			return nil, "", err
		}
		if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM comments WHERE ticket_id = $1`, items[i].ID).Scan(&items[i].Comments); err != nil {
			return nil, "", err
		}
	}
	if len(items) <= pageSize { // One more than a page was asked for, only to see whether there is more.
~~~
~~~go
	if len(items) <= pageSize { // One more than a page was asked for, only to see whether there is more.
~~~

<!-- run: ops/ask.sh agent1 /api/tickets /api/tickets /api/tickets -->

~~~bash
ops/ask.sh agent1 /api/tickets /api/tickets /api/tickets
~~~

~~~text
$ ops/ask.sh agent1 /api/tickets /api/tickets /api/tickets
GET /api/tickets                 200    8939 bytes    2 queries   7.01ms db   7.54ms
GET /api/tickets                 200    8939 bytes    2 queries   3.88ms db    4.6ms
GET /api/tickets                 200    8939 bytes    2 queries   2.66ms db   2.99ms
~~~

Two questions now: who are you, and the list. PostgreSQL still counts the comments fifty times. But it does so where they are, and nobody travels.

### Step 3. Slow on the first day

Agent 2 is new. They open "my tickets", and there are none yet.

<!-- run: ops/ask.sh agent2 "/api/tickets?mine=1" "/api/tickets?mine=1" "/api/tickets?mine=1" -->

~~~bash
ops/ask.sh agent2 "/api/tickets?mine=1" "/api/tickets?mine=1" "/api/tickets?mine=1"
~~~

~~~text
$ ops/ask.sh agent2 "/api/tickets?mine=1" "/api/tickets?mine=1" "/api/tickets?mine=1"
GET /api/tickets                 200      25 bytes    2 queries  23.46ms db  23.71ms
GET /api/tickets                 200      25 bytes    2 queries  22.26ms db  22.41ms
GET /api/tickets                 200      25 bytes    2 queries  17.93ms db  18.05ms
~~~

Only two queries, and an answer of a few bytes. Yet it's the slowest list of all. This time you *are* looking for a slow query. PostgreSQL can keep a record of all of them, with an extension that the lab has loaded from the start:

<!-- file: db/migrations/008_watch.sql -->
~~~sql
-- What every kind of query has cost so far.
CREATE EXTENSION pg_stat_statements;
~~~

<!-- run: ops/lab.sh migrate && ops/ask.sh agent2 "/api/tickets?mine=1" "/api/tickets?mine=1" /api/tickets > run/out && ops/lab.sh sql -c "SELECT calls, round(mean_exec_time::numeric, 2) AS ms, (shared_blks_hit + shared_blks_read) / calls AS blocks, rows, left(regexp_replace(substring(query FROM 'WHERE \(.*'), '\s+', ' ', 'g'), 90) AS query FROM pg_stat_statements WHERE query LIKE '%FROM tickets t JOIN%' ORDER BY mean_exec_time DESC" -->

~~~bash
ops/lab.sh migrate
ops/ask.sh agent2 "/api/tickets?mine=1" "/api/tickets?mine=1" /api/tickets > run/out
ops/lab.sh sql -c "SELECT calls, round(mean_exec_time::numeric, 2) AS ms, (shared_blks_hit + shared_blks_read) / calls AS blocks, rows, left(regexp_replace(substring(query FROM 'WHERE \(.*'), '\s+', ' ', 'g'), 90) AS query FROM pg_stat_statements WHERE query LIKE '%FROM tickets t JOIN%' ORDER BY mean_exec_time DESC"
~~~

~~~text
$ ops/lab.sh migrate
desk: 008_watch
desk_empty: 008_watch
$ ops/ask.sh agent2 "/api/tickets?mine=1" "/api/tickets?mine=1" /api/tickets > run/out
$ ops/lab.sh sql -c "SELECT calls, round(mean_exec_time::numeric, 2) AS ms, (shared_blks_hit + shared_blks_read) / calls AS blocks, rows, left(regexp_replace(substring(query FROM 'WHERE \(.*'), '\s+', ' ', 'g'), 90) AS query FROM pg_stat_statements WHERE query LIKE '%FROM tickets t JOIN%' ORDER BY mean_exec_time DESC"
 calls |  ms   | blocks | rows |                                           query
-------+-------+--------+------+--------------------------------------------------------------------------------------------
     5 | 20.48 |   8770 |    0 | WHERE ($1::text = $4 OR t.customer_id = $2::bigint) AND t.assignee_id = $2 ORDER BY t.upda
     4 |  1.42 |    315 |  204 | WHERE ($1::text = $4 OR t.customer_id = $2::bigint) ORDER BY t.updated_at DESC, t.id DESC
(2 rows)
~~~

Look at `blocks` and `rows`. A block has 8 KB, so every call goes through almost 70 MB, and finds nothing. Ask how:

<!-- run: ops/lab.sh sql -c "EXPLAIN (ANALYZE, COSTS OFF, SUMMARY OFF) SELECT id FROM tickets t WHERE t.assignee_id = 2 ORDER BY t.updated_at DESC, t.id DESC LIMIT 51" -->

~~~bash
ops/lab.sh sql -c "EXPLAIN (ANALYZE, COSTS OFF, SUMMARY OFF) SELECT id FROM tickets t WHERE t.assignee_id = 2 ORDER BY t.updated_at DESC, t.id DESC LIMIT 51"
~~~

~~~text
$ ops/lab.sh sql -c "EXPLAIN (ANALYZE, COSTS OFF, SUMMARY OFF) SELECT id FROM tickets t WHERE t.assignee_id = 2 ORDER BY t.updated_at DESC, t.id DESC LIMIT 51"
                                          QUERY PLAN
----------------------------------------------------------------------------------------------
 Limit (actual time=25.085..28.963 rows=0 loops=1)
   ->  Sort (actual time=25.082..28.960 rows=0 loops=1)
         Sort Key: updated_at DESC, id DESC
         Sort Method: quicksort  Memory: 25kB
         ->  Gather (actual time=25.038..28.915 rows=0 loops=1)
               Workers Planned: 2
               Workers Launched: 2
               ->  Parallel Seq Scan on tickets t (actual time=19.672..19.673 rows=0 loops=3)
                     Filter: (assignee_id = 2)
                     Rows Removed by Filter: 66667
(10 rows)
~~~

PostgreSQL has no list of agent 2's tickets, so it reads **all** tickets, throws all of them away, and sorts nothing. For an agent with many tickets, it could go through the newest ones until it has fifty, and stop after a moment. For a new agent it would never have fifty. A `LIMIT` helps only those who have something.

That's why "slow for some" is such a good hint. Ask who, and what they have more or less of than the others. The repair is one line. Tickets without an agent aren't in this index, so it stays small:

<!-- file: db/migrations/009_mine.sql -->
~~~sql
CREATE INDEX tickets_of_agent ON tickets (assignee_id, updated_at DESC, id DESC) WHERE assignee_id IS NOT NULL;
~~~

<!-- run: ops/lab.sh migrate && ops/ask.sh agent2 "/api/tickets?mine=1" "/api/tickets?mine=1" "/api/tickets?mine=1" -->

~~~bash
ops/lab.sh migrate
ops/ask.sh agent2 "/api/tickets?mine=1" "/api/tickets?mine=1" "/api/tickets?mine=1"
~~~

~~~text
$ ops/lab.sh migrate
desk: 009_mine
desk_empty: 009_mine
$ ops/ask.sh agent2 "/api/tickets?mine=1" "/api/tickets?mine=1" "/api/tickets?mine=1"
GET /api/tickets                 200      25 bytes    2 queries   7.33ms db   7.58ms
GET /api/tickets                 200      25 bytes    2 queries   1.81ms db      2ms
GET /api/tickets                 200      25 bytes    2 queries   2.03ms db   2.14ms
~~~

### Step 4. Two robots talk to each other

A customer's mailbox answers every mail with "I'm on holiday". Your help desk answers every mail with "We've received your message". They've been talking all weekend.

<!-- run: { ops/lab.sh sql -c "INSERT INTO comments (ticket_id, author_id, body) SELECT 77, 1 + n % 2, 'This is an automatic answer. I am on holiday until Monday, and will read your message then. Number ' || n FROM generate_series(1, 20000) n"; } && ops/ask.sh agent1 /api/tickets/77 -->

~~~bash
ops/lab.sh sql -c "INSERT INTO comments (ticket_id, author_id, body) SELECT 77, 1 + n % 2, 'This is an automatic answer. I am on holiday until Monday, and will read your message then. Number ' || n FROM generate_series(1, 20000) n"
ops/ask.sh agent1 /api/tickets/77
~~~

~~~text
$ ops/lab.sh sql -c "INSERT INTO comments (ticket_id, author_id, body) SELECT 77, 1 + n % 2, 'This is an automatic answer. I am on holiday until Monday, and will read your message then. Number ' || n FROM generate_series(1, 20000) n"
$ ops/ask.sh agent1 /api/tickets/77
GET /api/tickets/{id}            200 3889919 bytes    3 queries  76.51ms db 104.16ms
~~~

Four megabytes, for one ticket. The browser has to make twenty thousand elements out of it, and the agent's phone gives up. The list has pages. Everything else that can grow needs them, too:

<!-- edit: internal/desk/desk.go -->
~~~go
	"errors"
~~~
~~~go
	"errors"
	"slices"
~~~

<!-- edit: internal/desk/desk.go -->
~~~go
	Comments  []Comment `json:"comments"`
~~~
~~~go
	Comments  []Comment `json:"comments"` // one page of them, the oldest first
	Earlier   int64     `json:"earlier"`  // ask for the comments before this one. 0: there are none
~~~

<!-- edit: internal/desk/desk.go -->
~~~go
func (s *Store) Ticket(ctx context.Context, who Person, id int64) (Ticket, error) {
~~~
~~~go
// Ticket gives back the ticket with its latest comments, or with the latest ones before a given comment.
func (s *Store) Ticket(ctx context.Context, who Person, id, before int64) (Ticket, error) {
~~~

<!-- edit: internal/desk/desk.go -->
~~~go
		WHERE c.ticket_id = $1 ORDER BY c.id`, id)
~~~
~~~go
		WHERE c.ticket_id = $1 AND ($2 = 0 OR c.id < $2) ORDER BY c.id DESC LIMIT $3`, id, before, pageSize+1)
~~~

<!-- edit: internal/desk/desk.go -->
~~~go
	t.Comments, err = pgx.CollectRows(rows, pgx.RowToStructByPos[Comment])
~~~
~~~go
	t.Comments, err = pgx.CollectRows(rows, pgx.RowToStructByPos[Comment])
	if len(t.Comments) > pageSize {
		t.Comments = t.Comments[:pageSize]
		t.Earlier = t.Comments[pageSize-1].ID
	}
	slices.Reverse(t.Comments)
~~~

<!-- edit: internal/desk/desk.go -->
~~~go
	if _, err := s.Ticket(ctx, who, id); err != nil {
~~~
~~~go
	if _, err := s.Ticket(ctx, who, id, 0); err != nil {
~~~

<!-- edit: internal/web/web.go -->
~~~go
	t, err := s.store.Ticket(r.Context(), who, id)
~~~
~~~go
	var before int64
	if text := r.URL.Query().Get("before"); text != "" {
		if before, err = number(text); err != nil {
			return errRequest
		}
	}
	t, err := s.store.Ticket(r.Context(), who, id, before)
~~~

<!-- edit: internal/desk/desk_test.go -->
~~~go
		before, _ := store.Ticket(ctx, ada, id)
		if _, err := store.AddComment(ctx, step.author, id, "", "Hello"); err != nil {
			t.Fatal(err)
		}
		after, err := store.Ticket(ctx, ada, id)
~~~
~~~go
		before, _ := store.Ticket(ctx, ada, id, 0)
		if _, err := store.AddComment(ctx, step.author, id, "", "Hello"); err != nil {
			t.Fatal(err)
		}
		after, err := store.Ticket(ctx, ada, id, 0)
~~~

<!-- edit: internal/desk/desk_test.go -->
~~~go
	got, _ := store.Ticket(ctx, ada, id)
~~~
~~~go
	got, _ := store.Ticket(ctx, ada, id, 0)
~~~

<!-- edit: internal/desk/desk_test.go -->
~~~go
	if _, err := store.Ticket(ctx, ada, 999); !errors.Is(err, ErrNotFound) {
~~~
~~~go
	if _, err := store.Ticket(ctx, ada, 999, 0); !errors.Is(err, ErrNotFound) {
~~~

<!-- run: ops/ask.sh agent1 /api/tickets/77 "/api/tickets/77?before=1000100" -->

~~~bash
ops/ask.sh agent1 /api/tickets/77 "/api/tickets/77?before=1000100"
~~~

~~~text
$ ops/ask.sh agent1 /api/tickets/77 "/api/tickets/77?before=1000100"
GET /api/tickets/{id}            200   10068 bytes    3 queries   8.55ms db      9ms
GET /api/tickets/{id}            200    9918 bytes    3 queries   2.28ms db   2.67ms
~~~

The latest comments come first, because that's what people want to read. `earlier` is the bookmark for the ones before.

**Everything that a person can add to without an end needs a page, or a limit.** Comments, tags, files, members of a team. Nobody plans for twenty thousand, and then there's a weekend.

### Step 5. A second away, and a minute down

You restart the server. For one second, nobody gets an answer. What do 300 open pages do in that second? They try again.

<!-- file: cmd/crowd/main.go -->
~~~go
// crowd shows what many browsers do to a server that comes back after a short break, with different ideas of "try again".
package main

import (
	"fmt"
	"io"
	"math/rand/v2"
	"net"
	"net/http"
	"sync"
	"sync/atomic"
	"time"
)

const (
	clients = 300
	down    = time.Second            // the server is away for this long
	work    = 5 * time.Millisecond   // and then needs this for each answer, one after the other
	patient = 500 * time.Millisecond // a browser waits this long for an answer
	enough  = 8 * time.Second        // and then the experiment is over
)

func main() {
	fixed := func(int) time.Duration { return 100 * time.Millisecond }
	fmt.Printf("%-38s %8s %8s %8s %8s\n", "try again", "requests", "in vain", "served", "after")
	for _, idea := range []struct {
		name  string
		wait  func(try int) time.Duration
		looks bool // the server looks whether somebody still waits, before it does the work
	}{
		{"at once", func(int) time.Duration { return time.Millisecond }, false},
		{"after 100 ms", fixed, false},
		{"after 100 ms, and the server looks", fixed, true},
		{"later and later, by chance", func(try int) time.Duration { return rand.N(min(100*time.Millisecond<<try, 4*time.Second)) }, false},
	} {
		requests, vain, served, took := run(idea.wait, idea.looks)
		fmt.Printf("%-38s %8d %8d %8d %6.1f s\n", idea.name, requests, vain, served, took.Seconds())
	}
}

func run(wait func(int) time.Duration, looks bool) (requests, vain, served int64, took time.Duration) {
	start := time.Now()
	var asked, late, happy atomic.Int64
	var one sync.Mutex
	handler := func(w http.ResponseWriter, r *http.Request) {
		asked.Add(1)
		if time.Since(start) < down {
			http.Error(w, "away", http.StatusServiceUnavailable)
			return
		}
		one.Lock()
		defer one.Unlock()
		if looks && r.Context().Err() != nil {
			return
		}
		time.Sleep(work)
		if r.Context().Err() != nil {
			late.Add(1) // all this work, and nobody is there any more
		}
	}
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		panic(err)
	}
	server := &http.Server{Handler: http.HandlerFunc(handler)}
	go server.Serve(l)
	defer server.Close()
	client := &http.Client{Timeout: patient, Transport: &http.Transport{MaxIdleConnsPerHost: clients}}
	var all sync.WaitGroup
	for range clients {
		all.Go(func() {
			for try := 0; time.Since(start) < enough; try++ {
				answer, err := client.Get("http://" + l.Addr().String())
				if err == nil {
					io.Copy(io.Discard, answer.Body)
					answer.Body.Close()
					if answer.StatusCode == http.StatusOK {
						happy.Add(1)
						return
					}
				}
				time.Sleep(wait(try))
			}
		})
	}
	all.Wait()
	return asked.Load(), late.Load(), happy.Load(), time.Since(start)
}
~~~

<!-- run: go vet ./cmd/crowd && go run ./cmd/crowd -->

~~~bash
go vet ./cmd/crowd
go run ./cmd/crowd
~~~

~~~text
$ go vet ./cmd/crowd
$ go run ./cmd/crowd
try again                              requests  in vain   served    after
at once                                   55944     1200      109    8.0 s
after 100 ms                               5554     1207      100    8.2 s
after 100 ms, and the server looks         3643        3      300    3.0 s
later and later, by chance                 1798        0      300    3.9 s
~~~

This server can do 200 answers a second. For 300 clients, it needs a second and a half. So all should be well after three seconds.

With the first two ideas, it isn't. After eight seconds, most of them still have nothing. Look at "in vain": the server is busy all the time, with answers for people who've stopped waiting and have asked again. It works at full speed, and helps almost nobody. **The one-second break is long over, and the outage goes on, because the retries feed it.**

There are two ways out, and you want both:

- **The server looks whether anybody still waits,** before it does the work. Ours does: the request's context ends when the caller leaves, and then `pgx` doesn't even start.
- **The clients wait longer each time, and by chance.** Longer, so that there's air. By chance, because clients that all failed in the same moment would otherwise all come back in the same moment. This is called **exponential backoff with jitter**.

Now teach it to the page:

<!-- edit: page/app.js -->
~~~javascript
async function call(method, path, body, key) {
  const headers = { 'Content-Type': 'application/json' };
  if (key) headers['Idempotency-Key'] = key;
  const answer = await fetch(path, { method, headers, body: body && JSON.stringify(body) });
~~~
~~~javascript
// patiently tries again when the server is away, but only what's safe to do twice: reading, and writing with a key.
// It waits longer each time, and by chance, so that a thousand pages don't all come back in the same moment.
async function patiently(ask, safe) {
  for (let n = 0; ; n++) {
    const answer = await ask().catch(() => null); // null: there was no answer at all
    if (answer && ![502, 503].includes(answer.status)) return answer; // 504 means "too much work". Asking again would only add to it
    if (!safe || n === 6) throw new Error("The help desk can't be reached.");
    message.textContent = 'The help desk is away. Trying again…';
    await new Promise((done) => setTimeout(done, Math.random() * Math.min(250 * 2 ** n, 8000)));
  }
}

async function call(method, path, body, key) {
  const headers = { 'Content-Type': 'application/json' };
  if (key) headers['Idempotency-Key'] = key;
  const answer = await patiently(() => fetch(path, { method, headers, body: body && JSON.stringify(body) }), method === 'GET' || key);
~~~

<!-- edit: page/app.js -->
~~~javascript
  try { await work(); } catch (error) { message.textContent = error.message; }
~~~
~~~javascript
  try { await work(); message.textContent = ''; } catch (error) { message.textContent = error.message; }
~~~

<!-- edit: page/app.js -->
~~~javascript
    list.append(...page.tickets.map((t) => el('li', {}, el('a', { href: `#${t.id}` }, t.title), el('br'), el('small', {}, `${t.state}, ${when(t.updatedAt)}`))));
~~~
~~~javascript
    list.append(...page.tickets.map((t) => el('li', {}, el('a', { href: `#${t.id}` }, t.title), el('br'), el('small', {}, `${t.name}, ${t.state}, ${t.comments} comments, ${when(t.updatedAt)}`))));
~~~

<!-- edit: page/app.js -->
~~~javascript
  const change = (what) => attempt(async () => { await call('PATCH', `/api/tickets/${id}`, { version: t.version, ...what }); await showTicket(id); });
  main.replaceChildren(
    el('h2', {}, t.title), el('p', { className: 'text' }, t.body), el('small', {}, `${t.state}, ${when(t.createdAt)}`),
    ...t.comments.map((c) => el('article', {}, el('small', {}, `${c.author}, ${when(c.createdAt)}`), el('p', { className: 'text' }, c.body))),
    form('Answer', [['body', 'Your answer', 'area']], async (comment, key) => { await call('POST', `/api/tickets/${id}/comments`, comment, key); await showTicket(id); }));
~~~
~~~javascript
  const comment = (c) => el('article', {}, el('small', {}, `${c.author}, ${when(c.createdAt)}`), el('p', { className: 'text' }, c.body));
  const earlier = el('button', { type: 'button', hidden: !t.earlier }, 'Earlier');
  earlier.addEventListener('click', () => attempt(async () => {
    const page = await call('GET', `/api/tickets/${id}?before=${t.earlier}`);
    earlier.after(...page.comments.map(comment));
    t.earlier = page.earlier;
    earlier.hidden = !t.earlier;
  }));
  const change = (what) => attempt(async () => { await call('PATCH', `/api/tickets/${id}`, { version: t.version, ...what }); await showTicket(id); });
  main.replaceChildren(
    el('h2', {}, t.title), el('p', { className: 'text' }, t.body), el('small', {}, `${t.state}, ${when(t.createdAt)}`),
    earlier, ...t.comments.map(comment),
    form('Answer', [['body', 'Your answer', 'area']], async (answer, key) => { await call('POST', `/api/tickets/${id}/comments`, answer, key); await showTicket(id); }));
~~~

Three decisions are in `patiently`:

- **Only what's safe to do twice is sent twice.** Reading is, and so is writing with a key. A form without a key isn't: if the answer got lost, maybe the ticket exists.
- **504 isn't tried again.** It means "that was too much work". Doing it again is more of it.
- **It ends.** After seven tries, the person gets a message, and can decide.

Try it in the browser. Write a ticket, stop the server with Ctrl+C, press "Send", and read what the page says. Then start the server again. After a moment you have one ticket.

### Step 6. A price tag for everything

<!-- file: internal/web/cost_test.go -->
~~~go
package web

import (
	"fmt"
	"testing"
	"time"
)

// fill gives somebody many tickets. Their first one gets many comments.
func (s *site) fill(name string, tickets, comments int) {
	s.t.Helper()
	if _, err := s.pool.Exec(s.t.Context(), `
		INSERT INTO tickets (customer_id, title, body, updated_at)
		SELECT (SELECT id FROM people WHERE name = $1), 'Ticket ' || n, repeat('fire ', 100), now() - n * interval '1 minute' FROM generate_series(1, $2::int) n`, name, tickets); err != nil {
		s.t.Fatal(err)
	}
	if _, err := s.pool.Exec(s.t.Context(), `
		INSERT INTO comments (ticket_id, author_id, body)
		SELECT (SELECT min(id) FROM tickets WHERE customer_id = p.id), p.id, repeat('smoke ', 50)
		FROM people p, generate_series(1, $2::int) WHERE p.name = $1`, name, comments); err != nil {
		s.t.Fatal(err)
	}
}

// one asks the database for a single value.
func (s *site) one(query string) string {
	s.t.Helper()
	var text string
	if err := s.pool.QueryRow(s.t.Context(), `SELECT (`+query+`)::text`).Scan(&text); err != nil {
		s.t.Fatal(err)
	}
	return text
}

// Whether there are ten tickets or ten thousand, a page asks a few questions and has a few kilobytes.
func TestAPageHasAPrice(t *testing.T) {
	s := start(t)
	ada, agent := s.member("ada", "customer"), s.member("agent", "agent")
	s.fill("ada", 200, 2000)
	first := s.one(`SELECT min(id) FROM tickets`)
	for _, b := range []*browser{ada, agent} {
		for path, most := range map[string]int{"/api/tickets": 20_000, "/api/tickets?q=fire": 20_000, "/api/tickets/" + first: 40_000} {
			if r := b.cost("GET", path, nil); r.Queries > 3 || r.Bytes > most {
				t.Errorf("%s: %d queries, %d bytes", path, r.Queries, r.Bytes)
			}
		}
	}
}

func TestAllCommentsCanBeRead(t *testing.T) {
	s := start(t)
	ada := s.member("ada", "customer")
	s.fill("ada", 1, 120)
	seen, path := map[int]bool{}, "/api/tickets/"+s.one(`SELECT min(id) FROM tickets`)
	for next, pages := path, 0; next != ""; pages++ {
		page := into[struct {
			Comments []struct{ ID int }
			Earlier  int
		}](t, ada.want(200, "GET", next, nil))
		for i, c := range page.Comments {
			if seen[c.ID] || i > 0 && c.ID < page.Comments[i-1].ID {
				t.Fatalf("comment %d is there twice, or in the wrong place", c.ID)
			}
			seen[c.ID] = true
		}
		next = ""
		if page.Earlier != 0 {
			next = fmt.Sprintf("%s?before=%d", path, page.Earlier)
		}
	}
	if len(seen) != 120 {
		t.Errorf("%d comments, not 120", len(seen))
	}
	ada.want(400, "GET", path+"?before=x", nil)
}

// PostgreSQL counts the blocks of 8 KB that each query touches. That's a better measure than time: it's the same on every computer.
func TestNoQueryReadsHalfTheTable(t *testing.T) {
	s := start(t)
	ada, crowd, agent := s.member("ada", "customer"), s.member("crowd", "customer"), s.member("agent", "agent")
	bob := s.member("bob", "customer") // has no ticket, and the agent takes care of none
	s.fill("ada", 100, 2000)
	s.fill("crowd", 20_000, 5)
	if _, err := s.pool.Exec(t.Context(), `VACUUM ANALYZE`); err != nil {
		t.Fatal(err)
	}
	first := s.one(`SELECT min(id) FROM tickets`)
	for _, b := range []*browser{ada, bob, agent} {
		for _, path := range []string{"/api/tickets", "/api/tickets?state=open", "/api/tickets?q=zebra", "/api/tickets?mine=1"} {
			b.want(200, "GET", path, nil)
		}
	}
	crowd.want(200, "GET", "/api/tickets", nil)
	ada.want(200, "GET", "/api/tickets/"+first, nil)
	ada.want(201, "POST", "/api/tickets/"+first+"/comments", `{"body": "b"}`)
	rows, err := s.pool.Query(t.Context(), `
		SELECT (shared_blks_hit + shared_blks_read) / calls, regexp_replace(query, '\s+', ' ', 'g') FROM pg_stat_statements
		WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database()) AND query ~ 'sessions|tickets' AND query !~ 'generate_series|VACUUM'`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	checked := 0
	for rows.Next() {
		var blocks int64
		var query string
		if err := rows.Scan(&blocks, &query); err != nil {
			t.Fatal(err)
		}
		checked++
		t.Logf("%5d blocks: %.150s", blocks, query)
		if blocks > 500 {
			t.Errorf("%d blocks for one call: %s", blocks, query)
		}
	}
	if checked < 6 {
		t.Errorf("only %d queries were found", checked)
	}
}

func TestSomethingTooLargeEnds(t *testing.T) {
	s := start(t)
	ada := s.member("ada", "customer")
	tx, err := s.pool.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(t.Context())
	if _, err := tx.Exec(t.Context(), `LOCK TABLE tickets`); err != nil { // somebody holds up everybody else
		t.Fatal(err)
	}
	ada.Timeout = 5 * time.Second // or this test would never end
	begin := time.Now()
	ada.want(504, "GET", "/api/tickets", nil)
	if took := time.Since(begin); took > 3*time.Second {
		t.Errorf("it took %s", took)
	}
}
~~~

<!-- run: set -o pipefail && . ./.lab.env && go vet ./... && go test ./... | grep -v 'no test files' && go test -run HalfTheTable -v ./internal/web | grep -E 'blocks:' | sort -k2 -n -r | cut -c1-120 | head -4 -->

~~~bash
. ./.lab.env
go vet ./...
go test ./... | grep -v 'no test files'
go test -run HalfTheTable -v ./internal/web | grep -E 'blocks:' | sort -k2 -n -r | cut -c1-120 | head -4
~~~

~~~text
$ . ./.lab.env
$ go vet ./...
$ go test ./... | grep -v 'no test files'
ok  	desk/internal/desk	0.717s
ok  	desk/internal/password	(cached)
ok  	desk/internal/web	5.890s
ok  	desk/page	(cached)
$ go test -run HalfTheTable -v ./internal/web | grep -E 'blocks:' | sort -k2 -n -r | cut -c1-120 | head -4
    cost_test.go:111:   123 blocks: SELECT t.id, t.title, t.state, t.customer_id, coalesce(t.assignee_id, $3), t.updated
    cost_test.go:111:    95 blocks: SELECT t.id, t.title, t.state, t.customer_id, coalesce(t.assignee_id, $4), t.updated
    cost_test.go:111:    27 blocks: UPDATE tickets SET updated_at = now(), version = version + $3, state = CASE $2 WHEN
    cost_test.go:111:    24 blocks: INSERT INTO sessions (token_hash, person_id, expires_at) VALUES ($1, $2, $3)
~~~

`TestNoQueryReadsHalfTheTable` asks PostgreSQL itself which queries ran in this test's database, and how many blocks each of them touched. Nobody has to keep a list of queries. If you add a new one tomorrow, and a test uses it, it's checked.

It makes 20,000 tickets, because with ten tickets nothing is ever slow. And somebody in it has *no* ticket. You've just learned why.

## Break it

Take the repairs out again, and see who notices. First the index, in the database that all tests are copied from:

<!-- run: set -o pipefail && . ./.lab.env && ops/lab.sh sql -d desk_empty -c "DROP INDEX tickets_of_agent" && { ! go test -run 'Cost|Price|HalfTheTable' ./internal/web 2>&1; } | grep 'for one call' | cut -c1-60 && ops/lab.sh sql -d desk_empty -f - < db/migrations/009_mine.sql -->

~~~bash
. ./.lab.env
ops/lab.sh sql -d desk_empty -c "DROP INDEX tickets_of_agent"
go test -run 'Cost|Price|HalfTheTable' ./internal/web 2>&1 | grep 'for one call' | cut -c1-60
ops/lab.sh sql -d desk_empty -f - < db/migrations/009_mine.sql
~~~

~~~text
$ . ./.lab.env
$ ops/lab.sh sql -d desk_empty -c "DROP INDEX tickets_of_agent"
$ go test -run 'Cost|Price|HalfTheTable' ./internal/web 2>&1 | grep 'for one call' | cut -c1-60
    cost_test.go:113: 750 blocks for one call: SELECT t.id,
$ ops/lab.sh sql -d desk_empty -f - < db/migrations/009_mine.sql
~~~

Now a mistake that this test does **not** notice. Somebody rewrites the count: first count the comments of all tickets, and then join.

<!-- run: . ./.lab.env && cp internal/desk/list.go run/list.bak && sed -i 's/(SELECT count(\*) FROM comments c WHERE c.ticket_id = t.id)/coalesce(k.n, 0)/; s/JOIN people p ON p.id = t.customer_id WHERE/JOIN people p ON p.id = t.customer_id LEFT JOIN (SELECT ticket_id, count(*) AS n FROM comments GROUP BY ticket_id) k ON k.ticket_id = t.id WHERE/' internal/desk/list.go && go test ./internal/desk ./internal/web && ops/ask.sh agent1 /api/tickets /api/tickets && cp run/list.bak internal/desk/list.go -->

~~~bash
. ./.lab.env
cp internal/desk/list.go run/list.bak
sed -i 's/(SELECT count(\*) FROM comments c WHERE c.ticket_id = t.id)/coalesce(k.n, 0)/; s/JOIN people p ON p.id = t.customer_id WHERE/JOIN people p ON p.id = t.customer_id LEFT JOIN (SELECT ticket_id, count(*) AS n FROM comments GROUP BY ticket_id) k ON k.ticket_id = t.id WHERE/' internal/desk/list.go
go test ./internal/desk ./internal/web
ops/ask.sh agent1 /api/tickets /api/tickets
cp run/list.bak internal/desk/list.go
~~~

~~~text
$ . ./.lab.env
$ cp internal/desk/list.go run/list.bak
$ sed -i 's/(SELECT count(\*) FROM comments c WHERE c.ticket_id = t.id)/coalesce(k.n, 0)/; s/JOIN people p ON p.id = t.customer_id WHERE/JOIN people p ON p.id = t.customer_id LEFT JOIN (SELECT ticket_id, count(*) AS n FROM comments GROUP BY ticket_id) k ON k.ticket_id = t.id WHERE/' internal/desk/list.go
$ go test ./internal/desk ./internal/web
ok  	desk/internal/desk	2.761s
ok  	desk/internal/web	5.579s
$ ops/ask.sh agent1 /api/tickets /api/tickets
GET /api/tickets                 200    8939 bytes    2 queries 418.27ms db 418.73ms
GET /api/tickets                 200    8939 bytes    2 queries 322.64ms db 322.99ms
$ cp run/list.bak internal/desk/list.go
~~~

The answers are right, and in the test's small database it's cheap: there are only two thousand comments to count. In the big one there are a million, and the page takes a hundred times longer. A test shows you what you've thought of. So before something goes out, run it once against a database of the real size, and read the line that every request writes.

## Check it

1. Your log shows 2 queries, 3 ms in the database, and 900 ms in total. Where do you look?
2. The page asks `/api/tickets` again when it gets a 503. The server gives a 503 because the database is too busy. Is trying again right here?
3. `pg_stat_statements` shows the *mean* time. Which of this lesson's problems could it hide?

<details><summary>Answers</summary>

1. Not at the queries. Either the request waited for a free connection, before the first query began, or for something in your own program, like a turn for a password hash. The gap between "db" and the total is the most useful number in that line.
2. It's right for one page, and wrong for all of them together. That's why the wait gets longer. A server that knows how busy it is can also say `Retry-After`, or answer with less. And if it's *always* too busy, no retry helps.
3. The new agent. If twenty agents have tickets and one has none, the mean looks fine. That's why you look at `max_exec_time`, too, or at the blocks. The best way is a test as somebody who has nothing.

</details>

**Explain it:** Why does nobody find N+1 by looking for slow queries? Why was "my tickets" slow for the one agent who had none? How can a break of one second become an outage of an hour?

**Read.** Marc Brooker, [*Exponential Backoff and Jitter*](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/). Compare the picture of "full jitter" with what `patiently` does.
