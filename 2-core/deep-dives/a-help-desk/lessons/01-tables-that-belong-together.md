# 01 Tables that belong together

## The problem

Switchyard has one important table: jobs. A help desk has at least three. A ticket belongs to a customer. A comment belongs to a ticket, and to the person who wrote it. If one of these is wrong, you get a ticket of nobody, or an answer that nobody can find.

You could check all that in Go. But then every program that ever writes to this database has to check it, too: the next version, the script from last summer, and Bob with `psql`. One of them won't.

## The mental model

- **A foreign key is a promise that the database keeps.** This number is a person, now and tomorrow. It doesn't matter who writes.
- **Deleting is the other half of the promise.** What happens to the tickets when the customer goes? "It's refused" is an answer, and so is "they go, too". "I don't know" isn't.
- **Two changes that belong together are one transaction.** An answer is written *and* it's the customer's turn now. Never only one of them.
- **An index is a second, sorted copy.** Without one, "all comments of ticket 77" means reading a million comments. PostgreSQL makes an index for a primary key. For a foreign key it doesn't, and it doesn't tell you either.

## The pattern

Let the database refuse what must never be, and translate its refusals into errors that your program knows. Test against a real PostgreSQL, with a fresh database for each test. And try out every query on a table with many rows, because with ten rows everything is fast.

## Build it

### Step 1. Three tables

<!-- file: db/migrations/001_tickets.sql -->
~~~sql
CREATE TABLE people (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    email text NOT NULL CHECK (email = lower(email) AND char_length(email) BETWEEN 3 AND 254),
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
    role text NOT NULL DEFAULT 'customer' CHECK (role IN ('customer', 'agent')),
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT one_account_per_email UNIQUE (email)
);
CREATE TABLE tickets (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    customer_id bigint NOT NULL REFERENCES people (id),
    title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
    body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 10000),
    -- open: it's our turn. waiting: it's the customer's turn. solved: nobody's.
    state text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'waiting', 'solved')),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE comments (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    ticket_id bigint NOT NULL REFERENCES tickets (id) ON DELETE CASCADE,
    author_id bigint NOT NULL REFERENCES people (id),
    body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 10000),
    created_at timestamptz NOT NULL DEFAULT now()
);
~~~

The `CHECK`s are about each row alone. `REFERENCES` is about two tables. Look at the two different promises: a ticket takes its comments along when it's deleted (`ON DELETE CASCADE`). A person who has tickets can't be deleted at all, because we didn't say anything, and refusing is the default.

Now a script for the lab. It starts PostgreSQL, applies the migrations, and writes the address into a file.

<!-- file: ops/lab.sh -->
~~~bash
#!/usr/bin/env bash
# lab.sh start|migrate|seed|sql|stop: a PostgreSQL for the help desk. Its address goes into .lab.env.
# There are two databases: "desk" is the one you work with, and "desk_empty" is what every test gets a copy of.
set -euo pipefail
cd "$(dirname "$0")/.."
name=${DESK_LAB:-desk-pg}
sql() { docker exec -i "$name" psql -X -q -U postgres -v ON_ERROR_STOP=1 "$@"; }
migrate() {
    local db file version
    for db in desk desk_empty; do
        sql -d "$db" -c 'SET client_min_messages = warning; CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY)'
        for file in db/migrations/*.sql; do
            version=$(basename "$file" .sql)
            [[ $(sql -d "$db" -Atc "SELECT count(*) FROM schema_migrations WHERE version = '$version'") = 0 ]] || continue
            # The change and the note that it's done are one transaction: both, or neither.
            { cat "$file"; echo "INSERT INTO schema_migrations VALUES ('$version');"; } | sql -d "$db" --single-transaction -f -
            echo "$db: $version"
        done
    done
}
case ${1:-} in
start)
    docker rm -f -v "$name" > /dev/null 2>&1 || true
    password=$(openssl rand -hex 16)
    docker run -d --name "$name" -e POSTGRES_PASSWORD="$password" -p 127.0.0.1::5432 --shm-size 256m postgres:17 \
        -c shared_preload_libraries=pg_stat_statements > /dev/null
    until docker exec "$name" psql -h 127.0.0.1 -U postgres -c 'SELECT 1' > /dev/null 2>&1; do sleep 0.3; done
    sql -c 'CREATE DATABASE desk' -c 'CREATE DATABASE desk_empty'
    (umask 077 && echo "export DESK_DB_URL=\"postgres://postgres:$password@$(docker port "$name" 5432/tcp)/desk?sslmode=disable\"" > .lab.env)
    migrate ;;
migrate) migrate ;;
seed) sql -d desk -f - < db/seed.sql ;;
sql) shift; sql -d desk "$@" ;;
stop) docker rm -f -v "$name" > /dev/null 2>&1 || true ;;
*) echo "lab.sh start|migrate|seed|sql|stop" >&2; exit 2 ;;
esac
~~~

<!-- run: chmod +x ops/lab.sh && ops/lab.sh start -->

~~~bash
chmod +x ops/lab.sh
ops/lab.sh start
~~~

~~~text
$ chmod +x ops/lab.sh
$ ops/lab.sh start
desk: 001_tickets
desk_empty: 001_tickets
~~~

You know this kind of migration from Core 03: numbered files, and a table that remembers which ones are done. The change and the note go into one transaction, so there's no state in between.

### Step 2. Try to break the promises

<!-- run: ops/lab.sh sql -c "INSERT INTO people (email, name) VALUES ('ada@example.test', 'Ada')" -c "INSERT INTO tickets (customer_id, title, body) VALUES (1, 'My printer', 'It is on fire.')" && { ops/lab.sh sql -c "INSERT INTO tickets (customer_id, title, body) VALUES (2, 'My phone', 'It rings.')" || true; } && { ops/lab.sh sql -c "INSERT INTO comments (ticket_id, author_id, body) VALUES (7, 1, 'Hello?')" || true; } && { ops/lab.sh sql -c "DELETE FROM people WHERE id = 1" || true; } -->

~~~bash
ops/lab.sh sql -c "INSERT INTO people (email, name) VALUES ('ada@example.test', 'Ada')" -c "INSERT INTO tickets (customer_id, title, body) VALUES (1, 'My printer', 'It is on fire.')"
ops/lab.sh sql -c "INSERT INTO tickets (customer_id, title, body) VALUES (2, 'My phone', 'It rings.')" || true
ops/lab.sh sql -c "INSERT INTO comments (ticket_id, author_id, body) VALUES (7, 1, 'Hello?')" || true
ops/lab.sh sql -c "DELETE FROM people WHERE id = 1" || true
~~~

~~~text
$ ops/lab.sh sql -c "INSERT INTO people (email, name) VALUES ('ada@example.test', 'Ada')" -c "INSERT INTO tickets (customer_id, title, body) VALUES (1, 'My printer', 'It is on fire.')"
$ ops/lab.sh sql -c "INSERT INTO tickets (customer_id, title, body) VALUES (2, 'My phone', 'It rings.')" || true
ERROR:  insert or update on table "tickets" violates foreign key constraint "tickets_customer_id_fkey"
DETAIL:  Key (customer_id)=(2) is not present in table "people".
$ ops/lab.sh sql -c "INSERT INTO comments (ticket_id, author_id, body) VALUES (7, 1, 'Hello?')" || true
ERROR:  insert or update on table "comments" violates foreign key constraint "comments_ticket_id_fkey"
DETAIL:  Key (ticket_id)=(7) is not present in table "tickets".
$ ops/lab.sh sql -c "DELETE FROM people WHERE id = 1" || true
ERROR:  update or delete on table "people" violates foreign key constraint "tickets_customer_id_fkey" on table "tickets"
DETAIL:  Key (id)=(1) is still referenced from table "tickets".
~~~

Three mistakes, and three refusals that say exactly what's wrong. No Go code was needed. And they hold for Bob, too.

### Step 3. Two years of a help desk

A help desk with one ticket is always fast. So you'll work with one that has been open for two years.

<!-- file: db/seed.sql -->
~~~sql
-- Two years of a help desk: 20 agents, 20,000 customers, 200,000 tickets and a million comments. The same every time.
BEGIN;
TRUNCATE people, tickets, comments RESTART IDENTITY CASCADE;
SELECT setseed(0.42) \g /dev/null
INSERT INTO people (email, name, role)
SELECT 'agent' || n || '@desk.test', 'Agent ' || n, 'agent' FROM generate_series(1, 20) n;
INSERT INTO people (email, name)
SELECT 'customer' || n || '@example.test', 'Customer ' || n FROM generate_series(1, 20000) n;

CREATE TEMP TABLE things AS SELECT row_number() OVER () AS n, w FROM unnest(string_to_array(
    'printer laptop screen keyboard invoice password account parcel phone router camera battery', ' ')) w;
CREATE TEMP TABLE troubles AS SELECT row_number() OVER () AS n, w FROM unnest(ARRAY[
    'does not start', 'is too slow', 'was charged twice', 'never arrived', 'shows an error', 'is locked',
    'makes a noise', 'stopped after the update', 'has the wrong address', 'is broken']) w;

-- Few customers write a lot, and most write little: that's what the square is for.
INSERT INTO tickets (customer_id, title, body, state, created_at, updated_at)
SELECT 21 + floor(20000 * r.who * r.who)::int, 'My ' || a.w || ' ' || b.w,
       'Hello, my ' || a.w || ' ' || b.w || ' since ' || (1 + r.n % 28) || ' days. The number on it is SN' || (100000 + r.n) || '. Please help.',
       CASE WHEN r.old > 0.02 THEN 'solved' WHEN r.state < 0.5 THEN 'open' ELSE 'waiting' END,
       timestamptz '2026-12-01' - r.old * interval '730 days', timestamptz '2026-12-01 15:00' - r.old * interval '730 days'
FROM (SELECT n, random() AS who, random() AS old, random() AS state, 1 + floor(random() * 12)::int AS a, 1 + floor(random() * 10)::int AS b
      FROM generate_series(1, 200000) n OFFSET 0) r
JOIN things a ON a.n = r.a JOIN troubles b ON b.n = r.b ORDER BY r.old DESC;

INSERT INTO comments (ticket_id, author_id, body, created_at)
SELECT t.id, CASE WHEN k % 2 = 1 THEN 1 + (t.id + k) % 20 ELSE t.customer_id END,
       CASE WHEN k % 2 = 1 THEN 'Have you tried to switch it off and on again? This is answer ' ELSE 'Yes, and it did not help. This is answer ' END || k || '.',
       t.created_at + k * interval '3 hours'
FROM tickets t, generate_series(1, 5) k ORDER BY t.id, k;
COMMIT;
VACUUM ANALYZE;
~~~

<!-- run: ops/lab.sh seed && ops/lab.sh sql -c "SELECT state, count(*) FROM tickets GROUP BY state" -c "SELECT customer_id, count(*) FROM tickets GROUP BY customer_id ORDER BY count(*) DESC LIMIT 3" -c "SELECT pg_size_pretty(pg_database_size('desk'))" -->

~~~bash
ops/lab.sh seed
ops/lab.sh sql -c "SELECT state, count(*) FROM tickets GROUP BY state" -c "SELECT customer_id, count(*) FROM tickets GROUP BY customer_id ORDER BY count(*) DESC LIMIT 3" -c "SELECT pg_size_pretty(pg_database_size('desk'))"
~~~

~~~text
$ ops/lab.sh seed
$ ops/lab.sh sql -c "SELECT state, count(*) FROM tickets GROUP BY state" -c "SELECT customer_id, count(*) FROM tickets GROUP BY customer_id ORDER BY count(*) DESC LIMIT 3" -c "SELECT pg_size_pretty(pg_database_size('desk'))"
  state  | count
---------+--------
 open    |   2014
 solved  | 195991
 waiting |   1995
(3 rows)

 customer_id | count
-------------+-------
          21 |  1403
          22 |   604
          23 |   442
(3 rows)

 pg_size_pretty
----------------
 187 MB
(1 row)
~~~

Look at the second table. One customer has more than a thousand tickets, and most have fewer than ten. Real data is always like this, and that matters: something can be fast for almost everybody and slow for your most important customer. Or the other way round, as you'll see in lesson 06.

### Step 4. The store

<!-- run: go get github.com/jackc/pgx/v5@v5.11.0 -->

~~~bash
go get github.com/jackc/pgx/v5@v5.11.0
~~~

All SQL goes into one package. The rest of the program never sees a table.

<!-- file: internal/desk/desk.go -->
~~~go
// Package desk keeps people, tickets and comments. All SQL of the help desk is in here.
package desk

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

var (
	ErrNotFound = errors.New("there's no such thing")
	ErrInvalid  = errors.New("not allowed as a value")
)

type Ticket struct {
	ID        int64     `json:"id"`
	Customer  int64     `json:"customer"`
	Title     string    `json:"title"`
	Body      string    `json:"body"`
	State     string    `json:"state"`
	CreatedAt time.Time `json:"createdAt"`
	UpdatedAt time.Time `json:"updatedAt"`
	Comments  []Comment `json:"comments"`
}

type Comment struct {
	ID        int64     `json:"id"`
	Author    string    `json:"author"`
	Body      string    `json:"body"`
	CreatedAt time.Time `json:"createdAt"`
}

type Store struct{ pool *pgxpool.Pool }

func New(pool *pgxpool.Pool) *Store { return &Store{pool: pool} }

// meaning turns what PostgreSQL refuses into an error that the rest of the program knows.
func meaning(err error) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	if pg, ok := errors.AsType[*pgconn.PgError](err); ok {
		switch pg.Code {
		case "23503": // a foreign key points to nothing
			return ErrNotFound
		case "23514", "22021": // a CHECK said no, or the text has a character that can't be stored
			return ErrInvalid
		}
	}
	return err
}

func (s *Store) CreateTicket(ctx context.Context, customer int64, title, body string) (int64, error) {
	var id int64
	err := s.pool.QueryRow(ctx, `INSERT INTO tickets (customer_id, title, body) VALUES ($1, $2, $3) RETURNING id`,
		customer, title, body).Scan(&id)
	return id, meaning(err)
}

func (s *Store) Ticket(ctx context.Context, id int64) (Ticket, error) {
	t := Ticket{ID: id}
	err := s.pool.QueryRow(ctx, `SELECT customer_id, title, body, state, created_at, updated_at FROM tickets WHERE id = $1`, id).
		Scan(&t.Customer, &t.Title, &t.Body, &t.State, &t.CreatedAt, &t.UpdatedAt)
	if err != nil {
		return Ticket{}, meaning(err)
	}
	rows, err := s.pool.Query(ctx, `
		SELECT c.id, p.name, c.body, c.created_at FROM comments c JOIN people p ON p.id = c.author_id
		WHERE c.ticket_id = $1 ORDER BY c.id`, id)
	if err != nil {
		return Ticket{}, err
	}
	t.Comments, err = pgx.CollectRows(rows, pgx.RowToStructByPos[Comment])
	return t, err
}

// AddComment writes the comment, and says whose turn it is now. Both happen, or neither does.
func (s *Store) AddComment(ctx context.Context, author, ticket int64, body string) (int64, error) {
	var id int64
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if err := tx.QueryRow(ctx, `INSERT INTO comments (ticket_id, author_id, body) VALUES ($1, $2, $3) RETURNING id`,
			ticket, author, body).Scan(&id); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `
			UPDATE tickets SET updated_at = now(), state = CASE p.role WHEN 'agent' THEN 'waiting' ELSE 'open' END
			FROM people p WHERE tickets.id = $1 AND p.id = $2`, ticket, author)
		return err
	})
	return id, meaning(err)
}
~~~

Three things to look at:

- **`meaning` is the translator.** PostgreSQL says `23503`, and the program hears "there's no such thing". Without it, the caller would get a 500 for a wrong number, and you'd look for a bug that isn't there.
- **`AddComment` is one transaction.** If the second statement fails, there's no comment.
- **Go doesn't check the length of a title.** The table does. A rule that's written down twice will be two rules one day.

### Step 5. A database for every test

Tests that share a database disturb each other. A database is only a directory with files, and PostgreSQL can copy one in a few milliseconds. So each test gets its own.

<!-- file: internal/testdb/testdb.go -->
~~~go
// Package testdb gives every test a database of its own, with all tables and no rows.
package testdb

import (
	"context"
	"crypto/rand"
	"os"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

func New(t testing.TB) *pgxpool.Pool {
	t.Helper()
	url := os.Getenv("DESK_DB_URL")
	if url == "" {
		t.Fatal("DESK_DB_URL isn't set. Run: ops/lab.sh start && . ./.lab.env")
	}
	ctx := context.Background()
	admin, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	name := "test_" + strings.ToLower(rand.Text())
	if _, err := admin.Exec(ctx, "CREATE DATABASE "+name+" TEMPLATE desk_empty"); err != nil {
		t.Fatal(err)
	}
	config, err := pgxpool.ParseConfig(url)
	if err != nil {
		t.Fatal(err)
	}
	config.ConnConfig.Database = name
	pool, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		pool.Close()
		if _, err := admin.Exec(ctx, "DROP DATABASE "+name+" WITH (FORCE)"); err != nil {
			t.Error(err)
		}
		admin.Close(ctx)
	})
	return pool
}
~~~

If the address is missing, this *fails*. It doesn't skip. A test that was skipped looks almost like one that has passed.

<!-- file: internal/desk/desk_test.go -->
~~~go
package desk

import (
	"errors"
	"strings"
	"testing"

	"desk/internal/testdb"

	"github.com/jackc/pgx/v5/pgxpool"
)

// person adds somebody, and gives back their number.
func person(t *testing.T, pool *pgxpool.Pool, name, role string) int64 {
	t.Helper()
	var id int64
	if err := pool.QueryRow(t.Context(), `INSERT INTO people (email, name, role) VALUES (lower($1) || '@example.test', $1, $2) RETURNING id`,
		name, role).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func TestTicketAndItsComments(t *testing.T) {
	t.Parallel()
	pool := testdb.New(t)
	store, ctx := New(pool), t.Context()
	ada, bob := person(t, pool, "Ada", "customer"), person(t, pool, "Bob", "agent")
	id, err := store.CreateTicket(ctx, ada, "My printer", "It's on fire.")
	if err != nil {
		t.Fatal(err)
	}
	for _, step := range []struct {
		author int64
		state  string
	}{{bob, "waiting"}, {ada, "open"}} {
		before, _ := store.Ticket(ctx, id)
		if _, err := store.AddComment(ctx, step.author, id, "Hello"); err != nil {
			t.Fatal(err)
		}
		after, err := store.Ticket(ctx, id)
		if err != nil || after.State != step.state || !after.UpdatedAt.After(before.UpdatedAt) || len(after.Comments) != len(before.Comments)+1 {
			t.Errorf("after a comment of %d: %+v, %v", step.author, after, err)
		}
	}
	got, _ := store.Ticket(ctx, id)
	if got.Title != "My printer" || got.Comments[0].Author != "Bob" || got.Comments[1].Author != "Ada" {
		t.Errorf("%+v", got)
	}
}

func TestWhatTheDatabaseRefuses(t *testing.T) {
	t.Parallel()
	pool := testdb.New(t)
	store, ctx := New(pool), t.Context()
	ada := person(t, pool, "Ada", "customer")
	ticket, err := store.CreateTicket(ctx, ada, "My printer", "It's on fire.")
	if err != nil {
		t.Fatal(err)
	}
	for name, c := range map[string]struct {
		try  func() (int64, error)
		want error
	}{
		"a ticket of nobody":        {func() (int64, error) { return store.CreateTicket(ctx, ada+1, "t", "b") }, ErrNotFound},
		"a ticket without a title":  {func() (int64, error) { return store.CreateTicket(ctx, ada, "", "b") }, ErrInvalid},
		"a title that's too long":   {func() (int64, error) { return store.CreateTicket(ctx, ada, strings.Repeat("é", 201), "b") }, ErrInvalid},
		"a zero byte":               {func() (int64, error) { return store.CreateTicket(ctx, ada, "a\x00b", "b") }, ErrInvalid},
		"a comment on nothing":      {func() (int64, error) { return store.AddComment(ctx, ada, ticket+100, "b") }, ErrNotFound},
		"a comment of nobody":       {func() (int64, error) { return store.AddComment(ctx, ada+1, ticket, "b") }, ErrNotFound},
		"a comment without a text":  {func() (int64, error) { return store.AddComment(ctx, ada, ticket, "") }, ErrInvalid},
		"the longest title is fine": {func() (int64, error) { return store.CreateTicket(ctx, ada, strings.Repeat("é", 200), "b") }, nil},
	} {
		if _, err := c.try(); !errors.Is(err, c.want) {
			t.Errorf("%s: %v, not %v", name, err, c.want)
		}
	}
	if _, err := store.Ticket(ctx, 999); !errors.Is(err, ErrNotFound) {
		t.Errorf("a ticket that isn't there: %v", err)
	}
}
~~~

### Step 6. An API

<!-- file: internal/web/web.go -->
~~~go
// Package web is the help desk's HTTP side: it reads requests, asks the store, and writes answers.
package web

import (
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"strconv"

	"desk/internal/desk"
)

type server struct{ store *desk.Store }

// An action answers a request, or says what went wrong.
type action func(w http.ResponseWriter, r *http.Request) error

func New(store *desk.Store) http.Handler {
	s := &server{store: store}
	mux := http.NewServeMux()
	for pattern, do := range map[string]action{
		"POST /api/tickets":               s.createTicket,
		"GET /api/tickets/{id}":           s.ticket,
		"POST /api/tickets/{id}/comments": s.comment,
	} {
		mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
			if err := do(w, r); err != nil {
				fail(w, r, err)
			}
		})
	}
	return mux
}

var errRequest = errors.New("can't read the request")

// fail is the only place that turns an error into a status. What nobody has planned for goes into the log, not to the caller.
func fail(w http.ResponseWriter, r *http.Request, err error) {
	status := http.StatusInternalServerError
	for known, code := range map[error]int{errRequest: 400, desk.ErrInvalid: 400, desk.ErrNotFound: 404} {
		if errors.Is(err, known) {
			status = code
		}
	}
	text := err.Error()
	if status == http.StatusInternalServerError {
		log.Printf("%s %s: %v", r.Method, r.URL.Path, err)
		text = "something went wrong"
	}
	answer(w, status, map[string]string{"error": text})
}

func answer(w http.ResponseWriter, status int, v any) error {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	return json.NewEncoder(w).Encode(v)
}

func read(w http.ResponseWriter, r *http.Request, v any) error {
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
	d.DisallowUnknownFields()
	if d.Decode(v) != nil || d.More() {
		return errRequest
	}
	return nil
}

func number(text string) (int64, error) {
	n, err := strconv.ParseInt(text, 10, 64)
	if err != nil || n < 1 {
		return 0, desk.ErrNotFound
	}
	return n, nil
}

func (s *server) createTicket(w http.ResponseWriter, r *http.Request) error {
	who, err := number(r.Header.Get("X-Person")) // Anybody can write anything here. The next lesson ends that.
	if err != nil {
		return err
	}
	var in struct{ Title, Body string }
	if err := read(w, r, &in); err != nil {
		return err
	}
	id, err := s.store.CreateTicket(r.Context(), who, in.Title, in.Body)
	if err != nil {
		return err
	}
	return answer(w, http.StatusCreated, map[string]int64{"id": id})
}

func (s *server) ticket(w http.ResponseWriter, r *http.Request) error {
	id, err := number(r.PathValue("id"))
	if err != nil {
		return err
	}
	t, err := s.store.Ticket(r.Context(), id)
	if err != nil {
		return err
	}
	return answer(w, http.StatusOK, t)
}

func (s *server) comment(w http.ResponseWriter, r *http.Request) error {
	who, err := number(r.Header.Get("X-Person"))
	if err != nil {
		return err
	}
	ticket, err := number(r.PathValue("id"))
	if err != nil {
		return err
	}
	var in struct{ Body string }
	if err := read(w, r, &in); err != nil {
		return err
	}
	id, err := s.store.AddComment(r.Context(), who, ticket, in.Body)
	if err != nil {
		return err
	}
	return answer(w, http.StatusCreated, map[string]int64{"id": id})
}
~~~

<!-- file: cmd/desk/main.go -->
~~~go
// desk is the help desk's server.
package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"desk/internal/desk"
	"desk/internal/web"

	"github.com/jackc/pgx/v5/pgxpool"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	pool, err := pgxpool.New(ctx, os.Getenv("DESK_DB_URL"))
	if err != nil {
		log.Fatal(err)
	}
	defer pool.Close()
	if err := pool.Ping(ctx); err != nil {
		log.Fatal(err)
	}
	server := &http.Server{
		Addr: "127.0.0.1:8090", Handler: web.New(desk.New(pool)),
		ReadTimeout: 10 * time.Second, WriteTimeout: 20 * time.Second, IdleTimeout: time.Minute,
	}
	go func() {
		<-ctx.Done()
		last, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = server.Shutdown(last)
	}()
	log.Print("the help desk is at http://localhost:8090")
	if err := server.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
}
~~~

An action gives back an error, and `fail` alone decides which status that is. That's why no action can forget it. And what nobody has planned for goes into the log: a customer who reads "relation tickets doesn't exist" learns something about you, and nothing about their printer.

<!-- run: set -o pipefail && go mod tidy && go vet ./... && . ./.lab.env && go test ./... | grep -v 'no test files' -->

~~~bash
go mod tidy
go vet ./...
. ./.lab.env
go test ./... | grep -v 'no test files'
~~~

~~~text
$ go mod tidy
$ go vet ./...
$ . ./.lab.env
$ go test ./... | grep -v 'no test files'
ok  	desk/internal/desk	0.834s
~~~

Now use it. There's no login yet. The caller says who they are, and we believe it:

<!-- run: . ./.lab.env && go build -o bin/desk ./cmd/desk && { bin/desk 2> run/desk.log & } && sleep 1 && curl -s -H 'X-Person: 21' -d '{"title": "My printer", "body": "It is on fire."}' localhost:8090/api/tickets && curl -s -H 'X-Person: 1' -d '{"body": "Is it still on fire?"}' localhost:8090/api/tickets/200001/comments && curl -s localhost:8090/api/tickets/200001 && curl -s -w '%{http_code}\n' -H 'X-Person: 1' -d '{"body": "Hello?"}' localhost:8090/api/tickets/999999/comments && curl -s -w '%{http_code}\n' -H 'X-Person: 21' -d '{"title": "", "body": "b"}' localhost:8090/api/tickets && kill $! -->

~~~bash
. ./.lab.env
go build -o bin/desk ./cmd/desk
bin/desk 2> run/desk.log &
sleep 1
curl -s -H 'X-Person: 21' -d '{"title": "My printer", "body": "It is on fire."}' localhost:8090/api/tickets
curl -s -H 'X-Person: 1' -d '{"body": "Is it still on fire?"}' localhost:8090/api/tickets/200001/comments
curl -s localhost:8090/api/tickets/200001
curl -s -w '%{http_code}\n' -H 'X-Person: 1' -d '{"body": "Hello?"}' localhost:8090/api/tickets/999999/comments
curl -s -w '%{http_code}\n' -H 'X-Person: 21' -d '{"title": "", "body": "b"}' localhost:8090/api/tickets
kill $!
~~~

~~~text
$ . ./.lab.env
$ go build -o bin/desk ./cmd/desk
$ bin/desk 2> run/desk.log &
$ sleep 1
$ curl -s -H 'X-Person: 21' -d '{"title": "My printer", "body": "It is on fire."}' localhost:8090/api/tickets
{"id":200001}
$ curl -s -H 'X-Person: 1' -d '{"body": "Is it still on fire?"}' localhost:8090/api/tickets/200001/comments
{"id":1000001}
$ curl -s localhost:8090/api/tickets/200001
{"id":200001,"customer":21,"title":"My printer","body":"It is on fire.","state":"waiting","createdAt":"2026-12-29T15:08:13.423614-08:00","updatedAt":"2026-12-29T15:08:13.43729-08:00","comments":[{"id":1000001,"author":"Agent 1","body":"Is it still on fire?","createdAt":"2026-12-29T15:08:13.43729-08:00"}]}
$ curl -s -w '%{http_code}\n' -H 'X-Person: 1' -d '{"body": "Hello?"}' localhost:8090/api/tickets/999999/comments
{"error":"there's no such thing"}
404
$ curl -s -w '%{http_code}\n' -H 'X-Person: 21' -d '{"title": "", "body": "b"}' localhost:8090/api/tickets
{"error":"not allowed as a value"}
400
$ kill $!
~~~

Person 1 is an agent. So after the answer the ticket is `waiting`: it's the customer's turn.

## Break it

Somebody wants to be forgotten, and you have to delete one of their tickets. Ask PostgreSQL what it does, and for how long. The `ROLLBACK` brings the ticket back.

<!-- run: ops/lab.sh sql -c "BEGIN" -c "EXPLAIN (ANALYZE, COSTS OFF, SUMMARY OFF) DELETE FROM tickets WHERE id = 77" -c "ROLLBACK" -->

~~~bash
ops/lab.sh sql -c "BEGIN" -c "EXPLAIN (ANALYZE, COSTS OFF, SUMMARY OFF) DELETE FROM tickets WHERE id = 77" -c "ROLLBACK"
~~~

~~~text
$ ops/lab.sh sql -c "BEGIN" -c "EXPLAIN (ANALYZE, COSTS OFF, SUMMARY OFF) DELETE FROM tickets WHERE id = 77" -c "ROLLBACK"
                                        QUERY PLAN
------------------------------------------------------------------------------------------
 Delete on tickets (actual time=0.228..0.229 rows=0 loops=1)
   ->  Index Scan using tickets_pkey on tickets (actual time=0.110..0.111 rows=1 loops=1)
         Index Cond: (id = 77)
 Trigger for constraint comments_ticket_id_fkey: time=65.347 calls=1
(4 rows)
~~~

The ticket itself is found at once, because `id` has an index. Look at the last line. The *promise* takes the time: "take the comments along" means finding them first, and there's no index for that. So PostgreSQL reads all million comments to delete five of them. A customer with a thousand tickets would take a minute, and every one of these rows is locked in the meantime.

You'd have the same problem each time you open a ticket. Nobody would notice in the first month.

<!-- file: db/migrations/002_comments_by_ticket.sql -->
~~~sql
CREATE INDEX comments_by_ticket ON comments (ticket_id, id);
~~~

<!-- run: ops/lab.sh migrate && ops/lab.sh sql -c "BEGIN" -c "EXPLAIN (ANALYZE, COSTS OFF, SUMMARY OFF) DELETE FROM tickets WHERE id = 77" -c "ROLLBACK" -->

~~~bash
ops/lab.sh migrate
ops/lab.sh sql -c "BEGIN" -c "EXPLAIN (ANALYZE, COSTS OFF, SUMMARY OFF) DELETE FROM tickets WHERE id = 77" -c "ROLLBACK"
~~~

~~~text
$ ops/lab.sh migrate
desk: 002_comments_by_ticket
desk_empty: 002_comments_by_ticket
$ ops/lab.sh sql -c "BEGIN" -c "EXPLAIN (ANALYZE, COSTS OFF, SUMMARY OFF) DELETE FROM tickets WHERE id = 77" -c "ROLLBACK"
                                        QUERY PLAN
------------------------------------------------------------------------------------------
 Delete on tickets (actual time=0.155..0.156 rows=0 loops=1)
   ->  Index Scan using tickets_pkey on tickets (actual time=0.059..0.060 rows=1 loops=1)
         Index Cond: (id = 77)
 Trigger for constraint comments_ticket_id_fkey: time=0.391 calls=1
(4 rows)
~~~

**When you write `REFERENCES`, ask whether you need an index on that column.** The other foreign keys in this schema don't have one yet either. You'll meet them again.

On a table that people are using, `CREATE INDEX` keeps everybody from writing until it's done. `CREATE INDEX CONCURRENTLY` doesn't, but it takes longer, and it can't run inside a transaction. So our `migrate` couldn't use it. For a million rows on your laptop, that's fine.

## Check it

1. `AddComment` writes the comment first and changes the ticket afterwards. What does a reader see who looks at the ticket exactly in between?
2. Why does `testdb` need `desk_empty`? It could make an empty database and run the migrations each time.
3. A colleague says: "Foreign keys are slow, we check that in the application." When do they have a point, and what do they give up?

<details><summary>Answers</summary>

1. The old state, with neither of the two. Until the commit, nobody else sees any of it. That's true even though the reader runs two queries: the ticket and then its comments. But between *those* two, somebody else's commit can happen. Then the reader has an old ticket with a new comment. Here that does no harm.
2. It would work, and with two migrations you wouldn't notice. With two hundred, every test would wait for all of them. A copy takes the same time, however long the history is.
3. Each insert has to look up the row that it points to, and it locks that row for a moment. If you write a hundred thousand rows a second, or if the two tables live on different servers, that can be too much. In exchange, you have to find broken rows yourself, forever. For most applications that's a bad deal.

</details>

**Explain it:** What does the database promise with `REFERENCES`? What's the difference between refusing and cascading, and how do you choose? Why did deleting one ticket take so long, and why did no test notice?

**Read.** PostgreSQL's documentation on [foreign keys](https://www.postgresql.org/docs/17/ddl-constraints.html#DDL-CONSTRAINTS-FK). Look for the sentence that says why it doesn't create the index for you.
