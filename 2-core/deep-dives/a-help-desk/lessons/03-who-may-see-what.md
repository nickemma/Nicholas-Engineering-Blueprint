# 03 Who may see what?

## The problem

You know who's asking. So far, that's all you do with it. Log in as any customer, ask for ticket 77, and you get it.

It's not your ticket. Change the number in the address, and read the next one. With 200,000 tickets, that's a loop of three lines.

It's the most common hole in applications, and OWASP has it in first place. No tool finds it, because nothing looks wrong: the login works, the query is safe, and the answer is a 200. Only you know that it's the wrong person.

## The mental model

- **"Who are you?" and "may you?" are two questions.** The first one has an answer per request. The second one has an answer per request *and row*.
- **The rule belongs into the query.** "Load the ticket, then check whose it is" works until somebody writes the next query and forgets the check. `WHERE … AND it's yours` can't load the wrong one.
- **Not allowed to see it means: it isn't there.** A 403 says "there's such a ticket, but not for you". That's an answer that a stranger shouldn't get.
- **What a request may change is a list of what's allowed.** Never "whatever is in the JSON goes into the row".

## The pattern

Write the rule down once, as a piece of SQL, and use it in every query. Then make a table of all routes and all kinds of people, with the status that each should get. A test walks through the table. If a route isn't in it, the test fails, because somebody has to decide.

## Build it

### Step 1. See the hole

<!-- run: . ./.lab.env && go build -o bin/desk ./cmd/desk && { bin/desk 2> run/desk.log & } && sleep 1 && curl -s -d '{"email": "eve@example.test", "name": "Eve", "password": "curiosity killed nobody"}' localhost:8090/api/people && curl -s -c run/eve -d '{"email": "eve@example.test", "password": "curiosity killed nobody"}' localhost:8090/api/session && for n in 77 78 79; do curl -s -b run/eve localhost:8090/api/tickets/$n | cut -c1-110; done && kill $! -->

~~~bash
. ./.lab.env
go build -o bin/desk ./cmd/desk
bin/desk 2> run/desk.log &
sleep 1
curl -s -d '{"email": "eve@example.test", "name": "Eve", "password": "curiosity killed nobody"}' localhost:8090/api/people
curl -s -c run/eve -d '{"email": "eve@example.test", "password": "curiosity killed nobody"}' localhost:8090/api/session
for n in 77 78 79; do curl -s -b run/eve localhost:8090/api/tickets/$n | cut -c1-110; done
kill $!
~~~

~~~text
$ . ./.lab.env
$ go build -o bin/desk ./cmd/desk
$ bin/desk 2> run/desk.log &
$ sleep 1
$ curl -s -d '{"email": "eve@example.test", "name": "Eve", "password": "curiosity killed nobody"}' localhost:8090/api/people
{"id":20021}
$ curl -s -c run/eve -d '{"email": "eve@example.test", "password": "curiosity killed nobody"}' localhost:8090/api/session
{"ok":true}
$ for n in 77 78 79; do curl -s -b run/eve localhost:8090/api/tickets/$n | cut -c1-110; done
{"id":77,"customer":11992,"title":"My screen is locked","body":"Hello, my screen is locked since 11 days. The
{"id":78,"customer":18854,"title":"My camera is broken","body":"Hello, my camera is broken since 25 days. The
{"id":79,"customer":663,"title":"My screen is locked","body":"Hello, my screen is locked since 27 days. The nu
$ kill $!
~~~

Eve has had an account for one second.

### Step 2. One rule, in one place

Agents get something new, too: they take care of a ticket, and they say when it's solved.

<!-- file: db/migrations/004_assignee.sql -->
~~~sql
-- The agent who takes care of it. NULL: nobody yet.
ALTER TABLE tickets ADD COLUMN assignee_id bigint REFERENCES people (id);
~~~

<!-- edit: internal/desk/desk.go -->
~~~go
	ErrInvalid  = errors.New("not allowed as a value")
~~~
~~~go
	ErrInvalid  = errors.New("not allowed as a value")
	ErrAgents   = errors.New("only an agent can do that")
~~~

<!-- edit: internal/desk/desk.go -->
~~~go
	Customer  int64     `json:"customer"`
~~~
~~~go
	Customer  int64     `json:"customer"`
	Assignee  int64     `json:"assignee"` // 0: nobody
~~~

<!-- edit: internal/desk/desk.go -->
~~~go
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
~~~
~~~go
// sees is the rule, and this is its only place: agents see every ticket, and customers see their own.
// A query that uses it calls the table t, and passes who.Role and who.ID first.
const sees = `($1::text = 'agent' OR t.customer_id = $2::bigint)`

func (s *Store) CreateTicket(ctx context.Context, who Person, title, body string) (int64, error) {
	var id int64
	err := s.pool.QueryRow(ctx, `INSERT INTO tickets (customer_id, title, body) VALUES ($1, $2, $3) RETURNING id`,
		who.ID, title, body).Scan(&id)
	return id, meaning(err)
}

func (s *Store) Ticket(ctx context.Context, who Person, id int64) (Ticket, error) {
	t := Ticket{ID: id}
	err := s.pool.QueryRow(ctx, `
		SELECT t.customer_id, coalesce(t.assignee_id, 0), t.title, t.body, t.state, t.created_at, t.updated_at
		FROM tickets t WHERE t.id = $3 AND `+sees, who.Role, who.ID, id).
		Scan(&t.Customer, &t.Assignee, &t.Title, &t.Body, &t.State, &t.CreatedAt, &t.UpdatedAt)
~~~

<!-- edit: internal/desk/desk.go -->
~~~go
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
~~~go
func (s *Store) AddComment(ctx context.Context, who Person, ticket int64, body string) (int64, error) {
	var id int64
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		// The rule comes first. If this finds no ticket, there's nothing to comment on, and nobody learns why.
		if err := tx.QueryRow(ctx, `
			UPDATE tickets t SET updated_at = now(), state = CASE $1 WHEN 'agent' THEN 'waiting' ELSE 'open' END
			WHERE t.id = $3 AND `+sees+` RETURNING t.id`, who.Role, who.ID, ticket).Scan(&ticket); err != nil {
			return err
		}
		return tx.QueryRow(ctx, `INSERT INTO comments (ticket_id, author_id, body) VALUES ($1, $2, $3) RETURNING id`,
			ticket, who.ID, body).Scan(&id)
	})
	return id, meaning(err)
}

// A Change has only what an agent may change. What's nil stays as it is.
type Change struct {
	State    *string `json:"state"`
	Assignee *int64  `json:"assignee"` // 0: nobody
}

func (s *Store) ChangeTicket(ctx context.Context, who Person, id int64, c Change) error {
	if _, err := s.Ticket(ctx, who, id); err != nil {
		return err // Whoever can't see it gets the same answer as for a ticket that isn't there.
	}
	if who.Role != "agent" {
		return ErrAgents
	}
	done, err := s.pool.Exec(ctx, `
		UPDATE tickets SET updated_at = now(), state = coalesce($2, state),
			assignee_id = CASE WHEN $3::bigint IS NULL THEN assignee_id ELSE nullif($3, 0) END
		WHERE id = $1 AND (coalesce($3, 0) = 0 OR EXISTS (SELECT FROM people WHERE id = $3 AND role = 'agent'))`, id, c.State, c.Assignee)
	if err == nil && done.RowsAffected() == 0 {
		return ErrInvalid // a customer can't take care of a ticket
	}
	return meaning(err)
}
~~~

`sees` is the rule. It always uses `$1` and `$2`, so a query that has it also has to pass the person first. Forget the person, and it doesn't run at all.

Look at how `AddComment` has changed. The `UPDATE` with the rule comes first now. If it finds nothing, the comment is never written. And for a ticket that isn't yours, and for one that doesn't exist, it's the same line of code that says no. So the answers can't differ, not even by mistake.

`ChangeTicket` shows when a 403 is right: Ada *sees* her ticket, so there's nothing to hide. She just can't solve it herself.

`Change` has two fields. A customer who sends `{"customer": 1}` gets a 400, because `read` refuses fields that nobody knows. In many frameworks, one line copies the whole JSON into the row, and then `{"role": "agent"}` makes you an agent. That has a name: **mass assignment**.

<!-- edit: internal/web/web.go -->
~~~go
		{"GET /api/tickets/{id}", false, s.ticket},
~~~
~~~go
		{"GET /api/tickets/{id}", false, s.ticket},
		{"PATCH /api/tickets/{id}", false, s.change},
~~~

<!-- edit: internal/web/web.go -->
~~~go
	errRequest: 400, desk.ErrInvalid: 400, password.ErrLength: 400, errNobody: 401, desk.ErrLogin: 401,
~~~
~~~go
	errRequest: 400, desk.ErrInvalid: 400, password.ErrLength: 400, errNobody: 401, desk.ErrLogin: 401, desk.ErrAgents: 403,
~~~

<!-- edit: internal/web/web.go -->
~~~go
	id, err := s.store.CreateTicket(r.Context(), who.ID, in.Title, in.Body)
~~~
~~~go
	id, err := s.store.CreateTicket(r.Context(), who, in.Title, in.Body)
~~~

<!-- edit: internal/web/web.go -->
~~~go
func (s *server) ticket(w http.ResponseWriter, r *http.Request, _ desk.Person) error {
~~~
~~~go
func (s *server) ticket(w http.ResponseWriter, r *http.Request, who desk.Person) error {
~~~

<!-- edit: internal/web/web.go -->
~~~go
	t, err := s.store.Ticket(r.Context(), id)
~~~
~~~go
	t, err := s.store.Ticket(r.Context(), who, id)
~~~

<!-- edit: internal/web/web.go -->
~~~go
	return answer(w, http.StatusOK, t)
~~~
~~~go
	return answer(w, http.StatusOK, t)
}

func (s *server) change(w http.ResponseWriter, r *http.Request, who desk.Person) error {
	id, err := number(r.PathValue("id"))
	if err != nil {
		return err
	}
	var in desk.Change
	if err := read(w, r, &in); err != nil {
		return err
	}
	if err := s.store.ChangeTicket(r.Context(), who, id, in); err != nil {
		return err
	}
	return s.ticket(w, r, who)
~~~

<!-- edit: internal/web/web.go -->
~~~go
	id, err := s.store.AddComment(r.Context(), who.ID, ticket, in.Body)
~~~
~~~go
	id, err := s.store.AddComment(r.Context(), who, ticket, in.Body)
~~~

The tests for the store need a person now instead of a number:

<!-- edit: internal/desk/desk_test.go -->
~~~go
// person adds somebody, and gives back their number.
func person(t *testing.T, pool *pgxpool.Pool, name, role string) int64 {
	t.Helper()
	var id int64
	if err := pool.QueryRow(t.Context(), `INSERT INTO people (email, name, role) VALUES (lower($1) || '@example.test', $1, $2) RETURNING id`,
		name, role).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
~~~
~~~go
func person(t *testing.T, pool *pgxpool.Pool, name, role string) Person {
	t.Helper()
	p := Person{Name: name, Role: role}
	if err := pool.QueryRow(t.Context(), `INSERT INTO people (email, name, role) VALUES (lower($1) || '@example.test', $1, $2) RETURNING id`,
		name, role).Scan(&p.ID); err != nil {
		t.Fatal(err)
	}
	return p
~~~

<!-- edit: internal/desk/desk_test.go -->
~~~go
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
~~~
~~~go
		author Person
		state  string
	}{{bob, "waiting"}, {ada, "open"}} {
		before, _ := store.Ticket(ctx, ada, id)
		if _, err := store.AddComment(ctx, step.author, id, "Hello"); err != nil {
			t.Fatal(err)
		}
		after, err := store.Ticket(ctx, ada, id)
		if err != nil || after.State != step.state || !after.UpdatedAt.After(before.UpdatedAt) || len(after.Comments) != len(before.Comments)+1 {
			t.Errorf("after a comment of %s: %+v, %v", step.author.Name, after, err)
		}
	}
	got, _ := store.Ticket(ctx, ada, id)
~~~

<!-- edit: internal/desk/desk_test.go -->
~~~go
	ada := person(t, pool, "Ada", "customer")
~~~
~~~go
	ada, nobody := person(t, pool, "Ada", "customer"), Person{ID: 999, Role: "customer"}
~~~

<!-- edit: internal/desk/desk_test.go -->
~~~go
		"a ticket of nobody":        {func() (int64, error) { return store.CreateTicket(ctx, ada+1, "t", "b") }, ErrNotFound},
~~~
~~~go
		"a ticket of nobody":        {func() (int64, error) { return store.CreateTicket(ctx, nobody, "t", "b") }, ErrNotFound},
~~~

<!-- edit: internal/desk/desk_test.go -->
~~~go
		"a comment of nobody":       {func() (int64, error) { return store.AddComment(ctx, ada+1, ticket, "b") }, ErrNotFound},
~~~
~~~go
		"a comment of nobody":       {func() (int64, error) { return store.AddComment(ctx, nobody, ticket, "b") }, ErrNotFound},
~~~

<!-- edit: internal/desk/desk_test.go -->
~~~go
	if _, err := store.Ticket(ctx, 999); !errors.Is(err, ErrNotFound) {
~~~
~~~go
	if _, err := store.Ticket(ctx, ada, 999); !errors.Is(err, ErrNotFound) {
~~~

### Step 3. The table

<!-- file: internal/web/rights_test.go -->
~~~go
package web

import (
	"fmt"
	"strings"
	"testing"
)

// Who may do what, on Ada's ticket. A route that isn't in here fails the test: somebody has to decide.
var rights = map[string]struct {
	in                           string
	nobody, stranger, ada, agent int
}{
	"POST /api/people":                {`{"email": "%s@new.test", "name": "New", "password": "` + pass + `"}`, 201, 201, 201, 201},
	"POST /api/session":               {`{"email": "bob@example.test", "password": "` + pass + `"}`, 201, 201, 201, 201},
	"DELETE /api/session":             {``, 200, 200, 200, 200},
	"GET /api/me":                     {``, 401, 200, 200, 200},
	"POST /api/tickets":               {`{"title": "t", "body": "b"}`, 401, 201, 201, 201},
	"GET /api/tickets/{id}":           {``, 401, 404, 200, 200},
	"PATCH /api/tickets/{id}":         {`{"state": "solved"}`, 401, 404, 403, 200},
	"POST /api/tickets/{id}/comments": {`{"body": "b"}`, 401, 404, 201, 201},
}

func TestRights(t *testing.T) {
	s := start(t)
	ada := s.member("ada", "customer")
	s.member("bob", "customer")
	ticket := into[struct{ ID int }](t, ada.want(201, "POST", "/api/tickets", `{"title": "My printer", "body": "It's on fire."}`)).ID
	for n, route := range (&server{}).routes() {
		want, known := rights[route.pattern]
		if !known {
			t.Errorf("%s: who may do this? It isn't in the table", route.pattern)
			continue
		}
		method, path, _ := strings.Cut(strings.ReplaceAll(route.pattern, "{id}", fmt.Sprint(ticket)), " ")
		for name, c := range map[string]struct {
			as   *browser
			want int
		}{
			"nobody":   {s.browser(), want.nobody},
			"stranger": {s.member(fmt.Sprint("stranger", n), "customer"), want.stranger},
			"ada":      {ada, want.ada},
			"agent":    {s.member(fmt.Sprint("agent", n), "agent"), want.agent},
		} {
			got, text := c.as.send(method, path, strings.Replace(want.in, "%s", name, 1))
			if got != c.want {
				t.Errorf("%s as %s: %d, not %d: %s", route.pattern, name, got, c.want, text)
			}
			if got == 404 && text != "{\"error\":\"there's no such thing\"}\n" {
				t.Errorf("%s as %s says too much: %s", route.pattern, name, text)
			}
		}
		ada = s.browser() // she may have logged out
		ada.want(201, "POST", "/api/session", map[string]string{"email": "ada@example.test", "password": pass})
	}
}

func TestStrangersChangeNothing(t *testing.T) {
	s := start(t)
	ada, bob, agent := s.member("ada", "customer"), s.member("bob", "customer"), s.member("agent", "agent")
	path := fmt.Sprintf("/api/tickets/%d", into[struct{ ID int }](t, ada.want(201, "POST", "/api/tickets", `{"title": "My printer", "body": "It's on fire."}`)).ID)
	before := ada.want(200, "GET", path, nil)
	bob.want(404, "POST", path+"/comments", `{"body": "Hello"}`)
	bob.want(404, "PATCH", path, `{"state": "solved"}`)
	ada.want(403, "PATCH", path, `{"state": "solved"}`)
	if after := ada.want(200, "GET", path, nil); after != before {
		t.Errorf("somebody without the right has changed it:\n%s\n%s", before, after)
	}
	bobID := into[struct{ ID int }](t, bob.want(200, "GET", "/api/me", nil)).ID
	agentID := into[struct{ ID int }](t, agent.want(200, "GET", "/api/me", nil)).ID
	agent.want(400, "PATCH", path, fmt.Sprintf(`{"assignee": %d}`, bobID)) // Bob is a customer
	agent.want(400, "PATCH", path, `{"customer": 1}`)
	agent.want(400, "PATCH", path, `{"state": "lost"}`)
	for in, want := range map[string]string{
		fmt.Sprintf(`{"assignee": %d}`, agentID): fmt.Sprintf(`"assignee":%d`, agentID),
		`{"state": "solved"}`:                    `"state":"solved"`,
	} {
		if text := agent.want(200, "PATCH", path, in); !strings.Contains(text, want) {
			t.Errorf("%s: %s", in, text)
		}
	}
	if text := agent.want(200, "PATCH", path, `{"assignee": 0}`); !strings.Contains(text, `"assignee":0`) || !strings.Contains(text, `"state":"solved"`) {
		t.Errorf("one change has changed the other: %s", text)
	}
}
~~~

Read `rights` like a contract. Eight routes, four kinds of people. If somebody asks "can a customer close a ticket?", the answer is in here, and it's checked.

<!-- run: set -o pipefail && ops/lab.sh migrate && . ./.lab.env && go vet ./... && go test ./... | grep -v 'no test files' -->

~~~bash
ops/lab.sh migrate
. ./.lab.env
go vet ./...
go test ./... | grep -v 'no test files'
~~~

~~~text
$ ops/lab.sh migrate
desk: 004_assignee
desk_empty: 004_assignee
$ . ./.lab.env
$ go vet ./...
$ go test ./... | grep -v 'no test files'
ok  	desk/internal/desk	2.149s
ok  	desk/internal/password	(cached)
ok  	desk/internal/web	3.308s
~~~

<!-- run: . ./.lab.env && go build -o bin/desk ./cmd/desk && { bin/desk 2> run/desk.log & } && sleep 1 && for n in 77 78 999999; do curl -s -w '%{http_code}\n' -b run/eve localhost:8090/api/tickets/$n; done && curl -s -w '%{http_code}\n' -b run/eve -d '{"body": "Hello?"}' localhost:8090/api/tickets/77/comments && kill $! -->

~~~bash
. ./.lab.env
go build -o bin/desk ./cmd/desk
bin/desk 2> run/desk.log &
sleep 1
for n in 77 78 999999; do curl -s -w '%{http_code}\n' -b run/eve localhost:8090/api/tickets/$n; done
curl -s -w '%{http_code}\n' -b run/eve -d '{"body": "Hello?"}' localhost:8090/api/tickets/77/comments
kill $!
~~~

~~~text
$ . ./.lab.env
$ go build -o bin/desk ./cmd/desk
$ bin/desk 2> run/desk.log &
$ sleep 1
$ for n in 77 78 999999; do curl -s -w '%{http_code}\n' -b run/eve localhost:8090/api/tickets/$n; done
{"error":"there's no such thing"}
404
{"error":"there's no such thing"}
404
{"error":"there's no such thing"}
404
$ curl -s -w '%{http_code}\n' -b run/eve -d '{"body": "Hello?"}' localhost:8090/api/tickets/77/comments
{"error":"there's no such thing"}
404
$ kill $!
~~~

Eve can't tell ticket 77, which exists, from ticket 999999, which doesn't.

## Break it

A colleague adds a route, in a hurry: "all tickets of one customer, for the boss". Add it, too:

<!-- file: internal/web/hurry.go -->
~~~go
package web

import (
	"net/http"

	"desk/internal/desk"
)

func (s *server) hurry(w http.ResponseWriter, r *http.Request, _ desk.Person) error {
	return answer(w, http.StatusOK, "all tickets of customer "+r.PathValue("id"))
}
~~~

<!-- run: set -o pipefail && . ./.lab.env && cp internal/web/web.go run/web.bak && sed -i 's|^\t\t{"GET /api/me", false, s.me},|&\n\t\t{"GET /api/people/{id}/tickets", false, s.hurry},|' internal/web/web.go && { ! go test -run TestRights ./internal/web; } | head -4 && cp run/web.bak internal/web/web.go && rm internal/web/hurry.go -->

~~~bash
. ./.lab.env
cp internal/web/web.go run/web.bak
sed -i 's|^\t\t{"GET /api/me", false, s.me},|&\n\t\t{"GET /api/people/{id}/tickets", false, s.hurry},|' internal/web/web.go
go test -run TestRights ./internal/web | head -4
cp run/web.bak internal/web/web.go
rm internal/web/hurry.go
~~~

~~~text
$ . ./.lab.env
$ cp internal/web/web.go run/web.bak
$ sed -i 's|^\t\t{"GET /api/me", false, s.me},|&\n\t\t{"GET /api/people/{id}/tickets", false, s.hurry},|' internal/web/web.go
$ go test -run TestRights ./internal/web | head -4
--- FAIL: TestRights (2.16s)
    rights_test.go:32: GET /api/people/{id}/tickets: who may do this? It isn't in the table
FAIL
FAIL	desk/internal/web	2.234s
$ cp run/web.bak internal/web/web.go
$ rm internal/web/hurry.go
~~~

It compiles, it works, and nobody would have noticed in a review on a Friday. The test doesn't know whether the route is right. It knows that nobody has *decided*.

Now a mistake in the other direction. Take the rule out of `AddComment`:

<!-- run: set -o pipefail && . ./.lab.env && cp internal/desk/desk.go run/desk.bak && sed -i 's/WHERE t.id = $3 AND `+sees+` RETURNING/WHERE t.id = $3 AND ($2 > 0 OR `+sees+`) RETURNING/' internal/desk/desk.go && { ! go test ./internal/web 2>&1; } | grep -E '^ +[a-z_]+.go' && cp run/desk.bak internal/desk/desk.go -->

~~~bash
. ./.lab.env
cp internal/desk/desk.go run/desk.bak
sed -i 's/WHERE t.id = $3 AND `+sees+` RETURNING/WHERE t.id = $3 AND ($2 > 0 OR `+sees+`) RETURNING/' internal/desk/desk.go
go test ./internal/web 2>&1 | grep -E '^ +[a-z_]+.go'
cp run/desk.bak internal/desk/desk.go
~~~

~~~text
$ . ./.lab.env
$ cp internal/desk/desk.go run/desk.bak
$ sed -i 's/WHERE t.id = $3 AND `+sees+` RETURNING/WHERE t.id = $3 AND ($2 > 0 OR `+sees+`) RETURNING/' internal/desk/desk.go
$ go test ./internal/web 2>&1 | grep -E '^ +[a-z_]+.go'
    rights_test.go:63: POST /api/tickets/1/comments: 201, not 404: {"id":1}
    rights_test.go:47: POST /api/tickets/{id}/comments as stranger: 201, not 404: {"id":3}
$ cp run/desk.bak internal/desk/desk.go
~~~

Two tests notice. One says that the status is wrong, and the other one that the stranger's comment has arrived. You want both: a program can answer 404 *after* it has done the damage.

## Check it

1. Somebody suggests random ticket numbers, like `8f14e45f-…`, so that nobody can guess them. Does that close the hole?
2. Why does the rule live in the store, and not in a piece of middleware that checks each request before it gets there?
3. `TestRights` has a line for "stranger" and one for "nobody". An API gives 404 to a stranger and 401 to nobody. Does the 401 tell somebody without a login that the ticket exists?

<details><summary>Answers</summary>

1. It makes guessing useless, and that's good. But numbers get around: in mails, in screenshots, in the browser's history. Whoever has one still gets in. It's a second fence, and not the rule.
2. Middleware sees the address and the person. Whether *this ticket* belongs to *this person* is in the database. It would have to load the ticket, and then the store would load it again, and in between it could change. And lists and searches, which you'll build next, have no number in the address at all.
3. No. The 401 comes before anybody looks at the number, so it's the same for every number. The test for that is easy: ask for a ticket that doesn't exist, without a login.

</details>

**Explain it:** What's the difference between authentication and authorisation? Why is a 404 more honest *and* safer than a 403 here? What does the table notice that a normal test doesn't?

**Read.** OWASP Top 10, [*Broken Access Control*](https://owasp.org/Top10/2025/A01_2025-Broken_Access_Control/). Go through the list of common weaknesses, and find the ones that this lesson has closed. Which ones are still open in the help desk?
