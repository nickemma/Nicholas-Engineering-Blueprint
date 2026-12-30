# 04 Lists that stay fast

## The problem

An agent opens the help desk in the morning. They want to see what's new, and then a bit more, and sometimes that one ticket with the serial number on it.

"Show me tickets" is the query that every application has, and it's the first one that breaks. With a hundred tickets, anything works. With 200,000, page 1 is fast, page 4,000 isn't, and the search takes a second. And while somebody turns the pages, new tickets come in and push everything down.

## The mental model

- **A page number is a promise that nobody can keep.** "Page 3" means "skip 100 rows". The database has to walk past them, every time. And if a new row comes in at the top, page 3 begins with something you've already seen.
- **A cursor is a bookmark.** "Fifty tickets older than *this one*." An index leads straight there, no matter how deep you are.
- **A bookmark must be exact.** If two tickets have the same time, then "older than 10:15" skips one of them. So the bookmark is the time *and* the number.
- **A search needs another kind of index.** A normal one is sorted by the beginning of the text. `LIKE '%printer%'` has no beginning, so it reads everything. A **GIN index** is like the index at the end of a book: for each word, the list of rows that have it.

## The pattern

Sort by something that's unique, in an order that an index has. Ask for one row more than you show: if it comes, there's a next page. Put a limit on everything. And measure with a rare word *and* a common one, as somebody with three tickets *and* as somebody who sees all of them.

## Build it

### Step 1. Measure page 4,000

<!-- run: ops/lab.sh sql -c "EXPLAIN (ANALYZE, COSTS OFF, SUMMARY OFF) SELECT id, title FROM tickets ORDER BY updated_at DESC, id DESC LIMIT 50" | grep -v Worker -->

~~~bash
ops/lab.sh sql -c "EXPLAIN (ANALYZE, COSTS OFF, SUMMARY OFF) SELECT id, title FROM tickets ORDER BY updated_at DESC, id DESC LIMIT 50" | grep -v Worker
~~~

~~~text
$ ops/lab.sh sql -c "EXPLAIN (ANALYZE, COSTS OFF, SUMMARY OFF) SELECT id, title FROM tickets ORDER BY updated_at DESC, id DESC LIMIT 50" | grep -v Worker
                                          QUERY PLAN
-----------------------------------------------------------------------------------------------
 Limit (actual time=30.367..33.669 rows=50 loops=1)
   ->  Gather Merge (actual time=30.364..33.663 rows=50 loops=1)
         ->  Sort (actual time=26.681..26.683 rows=42 loops=3)
               Sort Key: updated_at DESC, id DESC
               Sort Method: top-N heapsort  Memory: 33kB
               ->  Parallel Seq Scan on tickets (actual time=0.066..15.774 rows=66667 loops=3)
(10 rows)
~~~

It reads all 200,000 tickets, and sorts them to find the fifty newest. That's what an index is for:

<!-- file: db/migrations/005_lists.sql -->
~~~sql
CREATE INDEX tickets_by_update ON tickets (updated_at DESC, id DESC);
CREATE INDEX tickets_of_customer ON tickets (customer_id, updated_at DESC, id DESC);
~~~

<!-- file: db/migrations/006_search.sql -->
~~~sql
ALTER TABLE tickets ADD COLUMN words tsvector NOT NULL GENERATED ALWAYS AS (to_tsvector('english', title || ' ' || body)) STORED;
ALTER TABLE comments ADD COLUMN words tsvector NOT NULL GENERATED ALWAYS AS (to_tsvector('english', body)) STORED;
CREATE INDEX tickets_by_word ON tickets USING gin (words);
CREATE INDEX comments_by_word ON comments USING gin (words);
~~~

The second index is for customers: *their* tickets, already in the right order. And `words` is a column that PostgreSQL fills in by itself. `to_tsvector` makes "printers" and "printer" the same word, and throws out words like "the".

<!-- run: ops/lab.sh migrate && ops/lab.sh sql -c "VACUUM ANALYZE" && page() { ops/lab.sh sql -c "EXPLAIN (ANALYZE, COSTS OFF, SUMMARY OFF) SELECT id, title FROM tickets $1 ORDER BY updated_at DESC, id DESC LIMIT 50 $2" | grep -E 'Limit|Scan'; } && page "" "OFFSET 0" && page "" "OFFSET 199900" && page "WHERE (updated_at, id) < ('2024-12-02', 0)" "" -->

~~~bash
ops/lab.sh migrate
ops/lab.sh sql -c "VACUUM ANALYZE"
page() { ops/lab.sh sql -c "EXPLAIN (ANALYZE, COSTS OFF, SUMMARY OFF) SELECT id, title FROM tickets $1 ORDER BY updated_at DESC, id DESC LIMIT 50 $2" | grep -E 'Limit|Scan'; }
page "" "OFFSET 0"
page "" "OFFSET 199900"
page "WHERE (updated_at, id) < ('2024-12-02', 0)" ""
~~~

~~~text
$ ops/lab.sh migrate
desk: 005_lists
desk: 006_search
desk_empty: 005_lists
desk_empty: 006_search
$ ops/lab.sh sql -c "VACUUM ANALYZE"
$ page() { ops/lab.sh sql -c "EXPLAIN (ANALYZE, COSTS OFF, SUMMARY OFF) SELECT id, title FROM tickets $1 ORDER BY updated_at DESC, id DESC LIMIT 50 $2" | grep -E 'Limit|Scan'; }
$ page "" "OFFSET 0"
 Limit (actual time=0.084..0.103 rows=50 loops=1)
   ->  Index Scan using tickets_by_update on tickets (actual time=0.083..0.099 rows=50 loops=1)
$ page "" "OFFSET 199900"
 Limit (actual time=95.614..95.636 rows=50 loops=1)
   ->  Index Scan using tickets_by_update on tickets (actual time=0.072..89.841 rows=199950 loops=1)
$ page "WHERE (updated_at, id) < ('2024-12-02', 0)" ""
 Limit (actual time=0.029..0.042 rows=50 loops=1)
   ->  Index Scan using tickets_by_update on tickets (actual time=0.027..0.037 rows=50 loops=1)
~~~

The first page is fast now. The last page with `OFFSET` still isn't. Look at `rows` in the second scan: it walks past 199,950 tickets to show fifty. With the bookmark, the same index reads only the few that are left.

### Step 2. The list

<!-- file: internal/desk/list.go -->
~~~go
package desk

import (
	"context"
	"encoding/base64"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

const pageSize = 50

// An Item is a ticket in a list: without its text, because nobody reads fifty of them.
type Item struct {
	ID        int64     `json:"id"`
	Title     string    `json:"title"`
	State     string    `json:"state"`
	Customer  int64     `json:"customer"`
	Assignee  int64     `json:"assignee"`
	UpdatedAt time.Time `json:"updatedAt"`
}

// A Filter says which tickets somebody wants. What's empty doesn't matter.
type Filter struct {
	State string
	Words string
	Mine  bool   // those that this agent takes care of
	After string // the cursor from the page before
}

// A cursor is the place where a page ended: the last ticket's time and number. It isn't a secret, and it gives no rights.
func cursor(i Item) string {
	return base64.RawURLEncoding.EncodeToString(fmt.Appendf(nil, "%d.%d", i.UpdatedAt.UnixMicro(), i.ID))
}

func place(cursor string) (at time.Time, id int64, err error) {
	text, err := base64.RawURLEncoding.DecodeString(cursor)
	var micros int64
	if err == nil {
		_, err = fmt.Sscanf(string(text), "%d.%d", &micros, &id)
	}
	if err != nil {
		return at, 0, ErrInvalid
	}
	return time.UnixMicro(micros), id, nil
}

// Tickets gives back one page, the latest first, and the cursor for the next one. No cursor: that was all.
func (s *Store) Tickets(ctx context.Context, who Person, f Filter) ([]Item, string, error) {
	where, args := []string{sees}, []any{who.Role, who.ID}
	value := func(v any) string { // Values never become a part of the SQL text, only their numbers do.
		args = append(args, v)
		return fmt.Sprintf("$%d", len(args))
	}
	if f.State != "" {
		where = append(where, `t.state = `+value(f.State))
	}
	if f.Mine {
		where = append(where, `t.assignee_id = $2`)
	}
	if f.Words != "" {
		query := `websearch_to_tsquery('english', ` + value(f.Words) + `)`
		found := `t.id IN (SELECT id FROM tickets WHERE words @@ ` + query + `
			UNION SELECT ticket_id FROM comments WHERE words @@ ` + query + `)`
		if who.Role != "agent" { // Few tickets, so look into each of them. The other way reads what everybody has written.
			found = `(t.words @@ ` + query + ` OR EXISTS (SELECT FROM comments c WHERE c.ticket_id = t.id AND c.words @@ ` + query + `))`
		}
		where = append(where, found)
	}
	if f.After != "" {
		at, id, err := place(f.After)
		if err != nil {
			return nil, "", err
		}
		where = append(where, `(t.updated_at, t.id) < (`+value(at)+`, `+value(id)+`)`)
	}
	rows, err := s.pool.Query(ctx, `
		SELECT t.id, t.title, t.state, t.customer_id, coalesce(t.assignee_id, 0), t.updated_at
		FROM tickets t WHERE `+strings.Join(where, " AND ")+`
		ORDER BY t.updated_at DESC, t.id DESC LIMIT `+fmt.Sprint(pageSize+1), args...)
	if err != nil {
		return nil, "", err
	}
	items, err := pgx.CollectRows(rows, pgx.RowToStructByPos[Item])
	if err != nil {
		return nil, "", meaning(err)
	}
	if len(items) <= pageSize { // One more than a page was asked for, only to see whether there is more.
		return items, "", nil
	}
	return items[:pageSize], cursor(items[pageSize-1]), nil
}
~~~

- **The condition is put together in Go, but the values never are.** `value` hands out numbers like `$3`. So no text of a user ever becomes SQL.
- **`(a, b) < (x, y)`** compares like words in a dictionary: first the time, and only if it's the same, the number. One condition, one jump in the index.
- **The cursor isn't secret.** It's a time and a number in base64, so that nobody gets the idea to do arithmetic with it. What protects the tickets is `sees`, which is in here, too.
- **A customer's search is a different one.** You'll see in a moment why.

<!-- edit: internal/web/web.go -->
~~~go
		{"POST /api/tickets", false, s.createTicket},
~~~
~~~go
		{"POST /api/tickets", false, s.createTicket},
		{"GET /api/tickets", false, s.tickets},
~~~

<!-- edit: internal/web/web.go -->
~~~go
}

func (s *server) ticket(w http.ResponseWriter, r *http.Request, who desk.Person) error {
~~~
~~~go
}

func (s *server) tickets(w http.ResponseWriter, r *http.Request, who desk.Person) error {
	q := r.URL.Query()
	f := desk.Filter{State: q.Get("state"), Words: q.Get("q"), Mine: q.Get("mine") != "", After: q.Get("after")}
	if len(f.Words) > 200 {
		return errRequest
	}
	items, next, err := s.store.Tickets(r.Context(), who, f)
	if err != nil {
		return err
	}
	return answer(w, http.StatusOK, map[string]any{"tickets": items, "next": next})
}

func (s *server) ticket(w http.ResponseWriter, r *http.Request, who desk.Person) error {
~~~

A new route, so the table wants a line:

<!-- edit: internal/web/rights_test.go -->
~~~go
	"POST /api/tickets":               {`{"title": "t", "body": "b"}`, 401, 201, 201, 201},
~~~
~~~go
	"POST /api/tickets":               {`{"title": "t", "body": "b"}`, 401, 201, 201, 201},
	"GET /api/tickets":                {``, 401, 200, 200, 200},
~~~

<!-- file: internal/desk/list_test.go -->
~~~go
package desk

import (
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"desk/internal/testdb"

	"github.com/jackc/pgx/v5/pgxpool"
)

// fill writes n tickets of this customer. Every three of them have the same time, because that's what breaks lists.
func fill(t *testing.T, pool *pgxpool.Pool, who Person, n int) {
	t.Helper()
	if _, err := pool.Exec(t.Context(), `
		INSERT INTO tickets (customer_id, title, body, updated_at)
		SELECT $1, 'Ticket ' || n, 'It is on fire.', timestamptz '2026-01-01' + (n / 3) * interval '1 microsecond' FROM generate_series(1, $2::int) n`, who.ID, n); err != nil {
		t.Fatal(err)
	}
}

// walk reads all pages, and calls between after each of them.
func walk(t *testing.T, store *Store, who Person, f Filter, between func()) []int64 {
	t.Helper()
	var all []int64
	for {
		items, next, err := store.Tickets(t.Context(), who, f)
		if err != nil {
			t.Fatal(err)
		}
		for _, i := range items {
			all = append(all, i.ID)
		}
		if next == "" {
			return all
		}
		f.After = next
		between()
	}
}

func TestPagesHaveEveryTicketOnce(t *testing.T) {
	t.Parallel()
	pool := testdb.New(t)
	store := New(pool)
	ada, bob := person(t, pool, "Ada", "customer"), person(t, pool, "Bob", "customer")
	fill(t, pool, ada, 200)
	fill(t, pool, bob, 7)
	agent := person(t, pool, "Agent", "agent")
	for _, c := range []struct {
		who  Person
		want int
	}{{ada, 200}, {bob, 7}, {agent, 207}} {
		// While somebody turns the pages, new tickets come in. They belong on the first page, and push nothing around.
		all := walk(t, store, c.who, Filter{}, func() {
			if _, err := store.CreateTicket(t.Context(), c.who, "new", "b"); err != nil {
				t.Fatal(err)
			}
		})
		if unique := slices.Compact(slices.Sorted(slices.Values(all))); len(all) != c.want || len(unique) != c.want {
			t.Errorf("%s: %d tickets, %d of them different, not %d", c.who.Name, len(all), len(unique), c.want)
		}
		if _, err := pool.Exec(t.Context(), `DELETE FROM tickets WHERE title = 'new'`); err != nil {
			t.Fatal(err)
		}
	}
	fill(t, pool, bob, 43) // exactly one page: there's no next one
	if items, next, err := store.Tickets(t.Context(), bob, Filter{}); len(items) != 50 || next != "" || err != nil {
		t.Errorf("%d tickets, next %q, %v", len(items), next, err)
	}
}

func TestFilters(t *testing.T) {
	t.Parallel()
	pool := testdb.New(t)
	store, ctx := New(pool), t.Context()
	ada, bob, agent := person(t, pool, "Ada", "customer"), person(t, pool, "Bob", "customer"), person(t, pool, "Agent", "agent")
	ids := map[string]int64{}
	for title, who := range map[string]Person{"My printers are slow": ada, "A 100% broken door": ada, "Bob's printer": bob} {
		id, err := store.CreateTicket(ctx, who, title, "Please help.")
		if err != nil {
			t.Fatal(err)
		}
		ids[title] = id
	}
	if _, err := store.AddComment(ctx, agent, ids["A 100% broken door"], "Is there a zebra?"); err != nil {
		t.Fatal(err)
	}
	if err := store.ChangeTicket(ctx, agent, ids["Bob's printer"], Change{Assignee: &agent.ID}); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		who    Person
		filter Filter
		want   string
	}{
		{agent, Filter{Words: "printer"}, "Bob's printer|My printers are slow"},
		{ada, Filter{Words: "printer"}, "My printers are slow"},
		{ada, Filter{Words: "zebra"}, "A 100% broken door"},
		{bob, Filter{Words: "zebra"}, ""},
		{ada, Filter{Words: `"on fire" OR (`}, ""}, // what isn't a proper query finds nothing, and breaks nothing
		{ada, Filter{Words: "'; DROP TABLE tickets; --"}, ""},
		{agent, Filter{State: "waiting"}, "A 100% broken door"},
		{agent, Filter{Mine: true}, "Bob's printer"},
		{agent, Filter{Mine: true, State: "solved"}, ""},
		{ada, Filter{Words: "please"}, "A 100% broken door|My printers are slow"},
	} {
		items, _, err := store.Tickets(ctx, c.who, c.filter)
		var titles []string
		for _, i := range items {
			titles = append(titles, i.Title)
		}
		slices.Sort(titles)
		if got := strings.Join(titles, "|"); got != c.want || err != nil {
			t.Errorf("%s asks for %+v: %q, not %q (%v)", c.who.Name, c.filter, got, c.want, err)
		}
	}
	for _, bad := range []string{"x", "?", cursor(Item{ID: 1, UpdatedAt: time.Now()})[:5]} {
		if _, _, err := store.Tickets(ctx, ada, Filter{After: bad}); !errors.Is(err, ErrInvalid) {
			t.Errorf("cursor %q: %v", bad, err)
		}
	}
	// A cursor from an agent's list shows a customer nothing new.
	items, _, err := store.Tickets(ctx, bob, Filter{After: cursor(Item{ID: 1 << 60, UpdatedAt: time.Now().Add(time.Hour)})})
	if len(items) != 1 || items[0].Title != "Bob's printer" || err != nil {
		t.Errorf("%+v, %v", items, err)
	}
}
~~~

`fill` gives every three tickets the same time. That's on purpose: it's what happens when somebody imports a thousand tickets at once, and it's where wrong bookmarks lose rows. `walk` goes further, and lets a new ticket come in after every page.

<!-- run: set -o pipefail && . ./.lab.env && go vet ./... && go test ./... | grep -v 'no test files' -->

~~~bash
. ./.lab.env
go vet ./...
go test ./... | grep -v 'no test files'
~~~

~~~text
$ . ./.lab.env
$ go vet ./...
$ go test ./... | grep -v 'no test files'
ok  	desk/internal/desk	1.901s
ok  	desk/internal/password	(cached)
ok  	desk/internal/web	3.179s
~~~

### Step 3. Use it

<!-- run: . ./.lab.env && go build -o bin/desk ./cmd/desk && { bin/desk 2> run/desk.log & } && sleep 1 && ask() { curl -s -b run/agent -c run/agent "$@"; } && ask -d '{"email": "agent1@desk.test", "password": "a printer on fire"}' localhost:8090/api/session && ask localhost:8090/api/tickets > run/page.json && python3 -c "import json; p = json.load(open('run/page.json')); print(len(p['tickets']), 'tickets, next:', p['next']); print(p['tickets'][-1])" && ask "localhost:8090/api/tickets?after=$(python3 -c "import json; print(json.load(open('run/page.json'))['next'])")" | python3 -c "import json, sys; print(json.load(sys.stdin)['tickets'][0])" && ask "localhost:8090/api/tickets?q=SN150000" | python3 -m json.tool | head -8 && for q in SN150000 printer answer again; do ask -o run/out -w "$q %{size_download} bytes %{time_total}s\n" "localhost:8090/api/tickets?q=$q"; done && kill $! -->

~~~bash
. ./.lab.env
go build -o bin/desk ./cmd/desk
bin/desk 2> run/desk.log &
sleep 1
ask() { curl -s -b run/agent -c run/agent "$@"; }
ask -d '{"email": "agent1@desk.test", "password": "a printer on fire"}' localhost:8090/api/session
ask localhost:8090/api/tickets > run/page.json
python3 -c "import json; p = json.load(open('run/page.json')); print(len(p['tickets']), 'tickets, next:', p['next']); print(p['tickets'][-1])"
ask "localhost:8090/api/tickets?after=$(python3 -c "import json; print(json.load(open('run/page.json'))['next'])")" | python3 -c "import json, sys; print(json.load(sys.stdin)['tickets'][0])"
ask "localhost:8090/api/tickets?q=SN150000" | python3 -m json.tool | head -8
for q in SN150000 printer answer again; do ask -o run/out -w "$q %{size_download} bytes %{time_total}s\n" "localhost:8090/api/tickets?q=$q"; done
kill $!
~~~

~~~text
$ . ./.lab.env
$ go build -o bin/desk ./cmd/desk
$ bin/desk 2> run/desk.log &
$ sleep 1
$ ask() { curl -s -b run/agent -c run/agent "$@"; }
$ ask -d '{"email": "agent1@desk.test", "password": "a printer on fire"}' localhost:8090/api/session
{"ok":true}
$ ask localhost:8090/api/tickets > run/page.json
$ python3 -c "import json; p = json.load(open('run/page.json')); print(len(p['tickets']), 'tickets, next:', p['next']); print(p['tickets'][-1])"
50 tickets, next: MTc5NjEyMDU5NTYxNjY0OS4xOTk5NTI
{'id': 199952, 'title': 'My laptop stopped after the update', 'state': 'open', 'customer': 4299, 'assignee': 0, 'updatedAt': '2026-12-01T02:23:15.616649-08:00'}
$ ask "localhost:8090/api/tickets?after=$(python3 -c "import json; print(json.load(open('run/page.json'))['next'])")" | python3 -c "import json, sys; print(json.load(sys.stdin)['tickets'][0])"
{'id': 199951, 'title': 'My password stopped after the update', 'state': 'open', 'customer': 4492, 'assignee': 0, 'updatedAt': '2026-12-01T02:18:05.024553-08:00'}
$ ask "localhost:8090/api/tickets?q=SN150000" | python3 -m json.tool | head -8
{
    "next": "",
    "tickets": [
        {
            "id": 73339,
            "title": "My parcel has the wrong address",
            "state": "solved",
            "customer": 261,
$ for q in SN150000 printer answer again; do ask -o run/out -w "$q %{size_download} bytes %{time_total}s\n" "localhost:8090/api/tickets?q=$q"; done
SN150000 171 bytes 0.020791s
printer 7115 bytes 0.132162s
answer 7161 bytes 0.655205s
again 25 bytes 0.002178s
$ kill $!
~~~

Look at the last four lines:

- A serial number is in one ticket. That's fast.
- "printer" is in 16,000 tickets. All of them are found and sorted, and then fifty are shown.
- "answer" is in all million comments. The index doesn't help, because the word is everywhere.
- "again" is in 600,000 comments, and nothing comes back! It's one of the words that English texts are full of, so `to_tsvector` throws it out. Somebody will report that as a bug one day, and now you know the answer.

The price of a search depends on the word. Remember that "answer" takes so long. It'll come back in lesson 07.

## Break it

In `Tickets`, customers get a query of their own. Is that worth the trouble? Let everybody use the agents' version, and be a customer with three tickets:

<!-- file: run/slow/slow.sh -->
~~~bash
# slow.sh: a customer with three tickets searches for a common word
. ./.lab.env
go build -o bin/desk ./cmd/desk
echo 'a printer on fire' | bin/desk password customer8980@example.test
bin/desk 2> run/desk.log &
sleep 1
curl -s -o run/out -c run/customer -d '{"email": "customer8980@example.test", "password": "a printer on fire"}' localhost:8090/api/session
for _ in 1 2 3; do curl -s -o run/out -b run/customer -w "%{http_code} %{time_total}s\n" "localhost:8090/api/tickets?q=answer"; done
kill $!
~~~

<!-- run: cp internal/desk/list.go run/list.bak && sed -i 's/if who.Role != "agent" {/if who.Role == "somebody else" {/' internal/desk/list.go && bash run/slow/slow.sh && cp run/list.bak internal/desk/list.go && bash run/slow/slow.sh && rm -r run/slow -->

~~~bash
cp internal/desk/list.go run/list.bak
sed -i 's/if who.Role != "agent" {/if who.Role == "somebody else" {/' internal/desk/list.go
bash run/slow/slow.sh
cp run/list.bak internal/desk/list.go
bash run/slow/slow.sh
rm -r run/slow
~~~

~~~text
$ cp internal/desk/list.go run/list.bak
$ sed -i 's/if who.Role != "agent" {/if who.Role == "somebody else" {/' internal/desk/list.go
$ bash run/slow/slow.sh
200 0.380815s
200 0.220474s
200 0.189076s
$ cp run/list.bak internal/desk/list.go
$ bash run/slow/slow.sh
200 0.008790s
200 0.003852s
200 0.003263s
$ rm -r run/slow
~~~

The customer has three tickets. Without the second version, PostgreSQL looks up "answer" in the index, gets a million comments of *everybody*, and then throws away all but fifteen of them. With it, it begins with the customer's own three tickets and looks into each.

Neither version is the better one. For an agent, who sees everything, "look into each ticket" would mean 200,000 of them for a rare word. **How a query should run depends on who's asking.** So test it as everybody who may ask.

## Check it

1. A ticket is on page 1. While you're reading, it gets a comment, and you go to page 2. Do you see it again? And what happens to a ticket on page 5 that gets a comment while you're on page 2?
2. The boss wants "page 1 of 4,000" at the bottom. What does that cost, and what could you offer instead?
3. `limit` isn't a parameter here. A colleague adds `?limit=`. What do you say?

<details><summary>Answers</summary>

1. Not again: page 2 has tickets that are older than the bookmark, and this one is newer now. The one on page 5 jumps to the top of the list. You'll miss it until you load page 1 again. With "sorted by last change", there's no way around it. But you never miss a ticket that hasn't changed.
2. To know the 4,000, somebody has to count all the tickets that match, and for each page again. Offer "More", as every long list on your phone does. Or count only up to 1,000, and write "more than 1,000".
3. Then it needs a maximum, or somebody asks for `limit=1000000`, and gets it. And a test for that maximum.

</details>

**Explain it:** Why does `OFFSET` get slower with every page? Why does the bookmark need two values? For whom is the search slow, and why can't an index fix that?

**Read.** Markus Winand, [*We need tool support for keyset pagination*](https://use-the-index-luke.com/no-offset). It's short. Then find out in PostgreSQL's documentation what `websearch_to_tsquery` does with quotes, `or` and a minus sign, and try it on your help desk.
