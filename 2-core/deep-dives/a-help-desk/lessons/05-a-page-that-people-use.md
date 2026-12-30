# 05 A page that people use

## The problem

Until now, your only user was `curl`. It does exactly what you say, once, and then it waits.

People don't. They click twice, because nothing seemed to happen. They write `<b>` into a title, or worse. Two agents open the same ticket, and both do something with it. One of them has had it open since before lunch. None of that is a mistake of theirs.

You'll build one page, without a framework. It's small enough to read all of it, and it has every problem that a large one has.

## The mental model

- **The page is only one more caller.** Everybody can send any request, without your page. So nothing that the page checks protects you. It's only there to be helpful.
- **Text of a user is text.** As soon as a program glues it into HTML, it can become a program itself, and it runs as whoever is reading. If that's an agent, it can read everything. That's **cross-site scripting**, XSS.
- **"Please make a ticket" can arrive twice.** Only the sender knows whether it's the same wish again. So the sender gives the wish a name, and you know that from Core 03: an idempotency key.
- **Whoever changes something has seen something.** "Solve it" means "solve what I've read". If somebody has written a new comment since, the agent should read that first. The one who changes something says which **version** they've seen.

## The pattern

Build the page out of elements and text, and never out of HTML strings. Send a policy along that switches off everything the page doesn't need, for the day when somebody forgets. Give each form a key, and each row a version. Let the database decide who came first.

## Build it

### Step 1. Once, and only on what I've seen

<!-- file: db/migrations/007_twice.sql -->
~~~sql
ALTER TABLE tickets ADD COLUMN version int NOT NULL DEFAULT 1;
-- What the page calls this attempt. The same person can't use a key for two tickets.
ALTER TABLE tickets ADD COLUMN key text CHECK (char_length(key) BETWEEN 1 AND 100);
ALTER TABLE tickets ADD CONSTRAINT one_ticket_per_key UNIQUE (customer_id, key);
ALTER TABLE comments ADD COLUMN key text CHECK (char_length(key) BETWEEN 1 AND 100);
ALTER TABLE comments ADD CONSTRAINT one_comment_per_key UNIQUE (author_id, key);
~~~

<!-- edit: internal/desk/desk.go -->
~~~go
	ErrAgents   = errors.New("only an agent can do that")
~~~
~~~go
	ErrAgents   = errors.New("only an agent can do that")
	ErrStale    = errors.New("somebody has changed this ticket in the meantime")
	ErrKey      = errors.New("this key belongs to something else")
~~~

<!-- edit: internal/desk/desk.go -->
~~~go
	State     string    `json:"state"`
~~~
~~~go
	State     string    `json:"state"`
	Version   int       `json:"version"` // one more after every change
~~~

<!-- edit: internal/desk/desk.go -->
~~~go
func (s *Store) CreateTicket(ctx context.Context, who Person, title, body string) (int64, error) {
	var id int64
	err := s.pool.QueryRow(ctx, `INSERT INTO tickets (customer_id, title, body) VALUES ($1, $2, $3) RETURNING id`,
		who.ID, title, body).Scan(&id)
~~~
~~~go
// CreateTicket makes one ticket per key, however often it's called. Without a key, it makes one per call.
func (s *Store) CreateTicket(ctx context.Context, who Person, key, title, body string) (int64, error) {
	var id int64
	var same bool
	err := s.pool.QueryRow(ctx, `
		INSERT INTO tickets (customer_id, key, title, body) VALUES ($1, nullif($2, ''), $3, $4)
		ON CONFLICT ON CONSTRAINT one_ticket_per_key DO NOTHING RETURNING id`, who.ID, key, title, body).Scan(&id)
	if !errors.Is(err, pgx.ErrNoRows) {
		return id, meaning(err)
	}
	err = s.pool.QueryRow(ctx, `SELECT id, title = $3 AND body = $4 FROM tickets WHERE customer_id = $1 AND key = $2`,
		who.ID, key, title, body).Scan(&id, &same)
	if err == nil && !same {
		return 0, ErrKey
	}
~~~

<!-- edit: internal/desk/desk.go -->
~~~go
		SELECT t.customer_id, coalesce(t.assignee_id, 0), t.title, t.body, t.state, t.created_at, t.updated_at
		FROM tickets t WHERE t.id = $3 AND `+sees, who.Role, who.ID, id).
		Scan(&t.Customer, &t.Assignee, &t.Title, &t.Body, &t.State, &t.CreatedAt, &t.UpdatedAt)
~~~
~~~go
		SELECT t.customer_id, coalesce(t.assignee_id, 0), t.title, t.body, t.state, t.version, t.created_at, t.updated_at
		FROM tickets t WHERE t.id = $3 AND `+sees, who.Role, who.ID, id).
		Scan(&t.Customer, &t.Assignee, &t.Title, &t.Body, &t.State, &t.Version, &t.CreatedAt, &t.UpdatedAt)
~~~

<!-- edit: internal/desk/desk.go -->
~~~go
// AddComment writes the comment, and says whose turn it is now. Both happen, or neither does.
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
~~~
~~~go
// AddComment writes the comment, and says whose turn it is now. Both happen, or neither does. With the same key, they happen once.
func (s *Store) AddComment(ctx context.Context, who Person, ticket int64, key, body string) (int64, error) {
	var id int64
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		// The rule comes first. If this finds no ticket, there's nothing to comment on, and nobody learns why.
		// It also locks the ticket, so a second request with the same key waits here until the first one is done.
		if err := tx.QueryRow(ctx, `SELECT t.id FROM tickets t WHERE t.id = $3 AND `+sees+` FOR UPDATE`,
			who.Role, who.ID, ticket).Scan(&ticket); err != nil {
			return err
		}
		err := tx.QueryRow(ctx, `
			INSERT INTO comments (ticket_id, author_id, key, body) VALUES ($1, $2, nullif($3, ''), $4)
			ON CONFLICT ON CONSTRAINT one_comment_per_key DO NOTHING RETURNING id`, ticket, who.ID, key, body).Scan(&id)
		if errors.Is(err, pgx.ErrNoRows) {
			var same bool
			err := tx.QueryRow(ctx, `SELECT id, ticket_id = $3 AND body = $4 FROM comments WHERE author_id = $1 AND key = $2`,
				who.ID, key, ticket, body).Scan(&id, &same)
			if err == nil && !same {
				return ErrKey
			}
			return err
		}
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `
			UPDATE tickets SET updated_at = now(), version = version + 1, state = CASE $2 WHEN 'agent' THEN 'waiting' ELSE 'open' END
			WHERE id = $1`, ticket, who.Role)
		return err
~~~

<!-- edit: internal/desk/desk.go -->
~~~go
type Change struct {
~~~
~~~go
type Change struct {
	Version  int     `json:"version"` // the one that the agent has seen
~~~

<!-- edit: internal/desk/desk.go -->
~~~go
	done, err := s.pool.Exec(ctx, `
		UPDATE tickets SET updated_at = now(), state = coalesce($2, state),
			assignee_id = CASE WHEN $3::bigint IS NULL THEN assignee_id ELSE nullif($3, 0) END
		WHERE id = $1 AND (coalesce($3, 0) = 0 OR EXISTS (SELECT FROM people WHERE id = $3 AND role = 'agent'))`, id, c.State, c.Assignee)
	if err == nil && done.RowsAffected() == 0 {
		return ErrInvalid // a customer can't take care of a ticket
~~~
~~~go
	if c.Assignee != nil && *c.Assignee != 0 {
		var agent bool
		err := s.pool.QueryRow(ctx, `SELECT role = 'agent' FROM people WHERE id = $1`, *c.Assignee).Scan(&agent)
		if errors.Is(err, pgx.ErrNoRows) || err == nil && !agent {
			return ErrInvalid // a customer can't take care of a ticket
		} else if err != nil {
			return err
		}
	}
	done, err := s.pool.Exec(ctx, `
		UPDATE tickets SET updated_at = now(), version = version + 1, state = coalesce($3, state),
			assignee_id = CASE WHEN $4::bigint IS NULL THEN assignee_id ELSE nullif($4, 0) END
		WHERE id = $1 AND version = $2`, id, c.Version, c.State, c.Assignee)
	if err == nil && done.RowsAffected() == 0 {
		return ErrStale
~~~

`CreateTicket` tries to insert. If the key is there already, `DO NOTHING` gives no row back, and the ticket from the first time is the answer. The caller can't tell whether it was the first time, and that's the point. The same key with another text is a mistake in the page, so it's refused.

In `AddComment`, look at the order. The ticket is locked first. If the same comment arrives twice at the same moment, the second request waits at that lock. When it gets there, the comment exists. The turn changes once, and the version goes up once.

In `ChangeTicket`, everything is in `WHERE id = $1 AND version = $2`. If somebody was faster, this finds no row. There's no lock that an agent could take home for lunch. It has a name: **optimistic locking**.

### Step 2. The page

<!-- file: page/page.go -->
~~~go
// Package page has the files that the browser gets. They're a part of the program.
package page

import "embed"

//go:embed index.html app.js style.css
var Files embed.FS
~~~

<!-- file: page/index.html -->
~~~html
<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>Help desk</title>
<link rel="stylesheet" href="/style.css">
<script type="module" src="/app.js"></script>
<header><h1><a href="#">Help desk</a></h1><p id="me"></p></header>
<p id="message" role="status"></p>
<main id="main"></main>
</html>
~~~

<!-- file: page/style.css -->
~~~css
body { max-width: 46rem; margin: 0 auto; padding: 1rem; font: 1rem/1.5 system-ui, sans-serif; color: #1c2024; background: #fff; }
header { display: flex; justify-content: space-between; align-items: baseline; }
h1 a { color: inherit; text-decoration: none; }
form { display: grid; gap: .5rem; margin: 1rem 0; }
form.row { display: flex; flex-wrap: wrap; align-items: end; }
label { display: grid; }
input, textarea, select, button { font: inherit; padding: .4rem .6rem; }
ul { list-style: none; padding: 0; }
li, article { border-top: 1px solid #d5d9de; padding: .6rem 0; }
.text { white-space: pre-wrap; overflow-wrap: anywhere; }
small { color: #59636e; }
#message:empty { display: none; }
#message { background: #fff3cd; padding: .5rem; }
~~~

<!-- file: page/app.js -->
~~~javascript
// The whole page. It asks /api for data, and builds elements out of the answers.
const main = document.querySelector('#main'), message = document.querySelector('#message');
let me = null;

// el makes an element. What people have written goes in as text, and never as HTML. A test makes sure of that.
function el(tag, properties, ...children) {
  const e = Object.assign(document.createElement(tag), properties);
  e.append(...children);
  return e;
}

async function call(method, path, body, key) {
  const headers = { 'Content-Type': 'application/json' };
  if (key) headers['Idempotency-Key'] = key;
  const answer = await fetch(path, { method, headers, body: body && JSON.stringify(body) });
  const data = await answer.json();
  if (answer.status === 401 && me) { me = null; location.hash = ''; }
  if (!answer.ok) throw new Error(data.error);
  return data;
}

// form builds a form. Its key belongs to what's written in it: a second click sends the same key, and a new text gets a new one.
function form(button, fields, send) {
  let key = crypto.randomUUID();
  const submit = el('button', {}, button);
  const f = el('form', {}, ...fields.map(([name, label, type]) =>
    el('label', {}, label, el(type === 'area' ? 'textarea' : 'input', { name, required: true, ...(type !== 'area' && { type }) }))), submit);
  f.addEventListener('input', () => { key = crypto.randomUUID(); });
  f.addEventListener('submit', async (event) => {
    event.preventDefault();
    submit.disabled = true;
    await attempt(() => send(Object.fromEntries(new FormData(f)), key));
    submit.disabled = false;
  });
  return f;
}

async function attempt(work) {
  message.textContent = '';
  try { await work(); } catch (error) { message.textContent = error.message; }
}

const when = (time) => new Date(time).toLocaleString();

function showLogin() {
  const login = (person) => call('POST', '/api/session', { email: person.email, password: person.password }).then(begin);
  main.replaceChildren(
    el('h2', {}, 'Log in'),
    form('Log in', [['email', 'Address', 'email'], ['password', 'Password', 'password']], login),
    el('h2', {}, 'New here?'),
    form('Make an account', [['name', 'Name', 'text'], ['email', 'Address', 'email'], ['password', 'Password (15 characters or more)', 'password']],
      async (person) => { await call('POST', '/api/people', person); await login(person); }));
}

async function showList() {
  const list = el('ul'), more = el('button', { hidden: true }, 'More');
  const words = el('input', { type: 'search', name: 'q' });
  const state = el('select', { name: 'state' }, ...['', 'open', 'waiting', 'solved'].map((s) => el('option', { value: s }, s || 'all')));
  let next = '', turn = 0;
  const load = async (first) => {
    const mine = ++turn;
    const page = await call('GET', '/api/tickets?' + new URLSearchParams({ q: words.value, state: state.value, after: first ? '' : next }));
    if (mine !== turn) return; // a later question was faster: this answer is an old one
    if (first) list.replaceChildren();
    list.append(...page.tickets.map((t) => el('li', {}, el('a', { href: `#${t.id}` }, t.title), el('br'), el('small', {}, `${t.state}, ${when(t.updatedAt)}`))));
    if (!list.childElementCount) list.append(el('li', {}, 'No tickets.'));
    next = page.next;
    more.hidden = !next;
  };
  const filter = el('form', { className: 'row' }, el('label', {}, 'Search', words), el('label', {}, 'State', state), el('button', {}, 'Show'));
  filter.addEventListener('submit', (event) => { event.preventDefault(); attempt(() => load(true)); });
  more.addEventListener('click', () => attempt(() => load(false)));
  main.replaceChildren(el('h2', {}, 'Tickets'), filter, list, more);
  if (me.role === 'customer') main.append(el('h2', {}, 'A new ticket'), form('Send', [['title', 'What is it about?', 'text'], ['body', 'What has happened?', 'area']],
    async (ticket, key) => { location.hash = (await call('POST', '/api/tickets', ticket, key)).id; }));
  await load(true);
}

async function showTicket(id) {
  const t = await call('GET', `/api/tickets/${id}`);
  const change = (what) => attempt(async () => { await call('PATCH', `/api/tickets/${id}`, { version: t.version, ...what }); await showTicket(id); });
  main.replaceChildren(
    el('h2', {}, t.title), el('p', { className: 'text' }, t.body), el('small', {}, `${t.state}, ${when(t.createdAt)}`),
    ...t.comments.map((c) => el('article', {}, el('small', {}, `${c.author}, ${when(c.createdAt)}`), el('p', { className: 'text' }, c.body))),
    form('Answer', [['body', 'Your answer', 'area']], async (comment, key) => { await call('POST', `/api/tickets/${id}/comments`, comment, key); await showTicket(id); }));
  if (me.role === 'agent') {
    const buttons = [['Solved', { state: 'solved' }], t.assignee === me.id ? ['Give it back', { assignee: 0 }] : ['I take it', { assignee: me.id }]];
    main.append(...buttons.map(([label, what]) => { const b = el('button', { type: 'button' }, label); b.addEventListener('click', () => change(what)); return b; }));
  }
}

function show() {
  const name = document.querySelector('#me');
  name.replaceChildren();
  if (!me) return showLogin();
  const out = el('button', { type: 'button' }, 'Log out');
  out.addEventListener('click', () => attempt(async () => { await call('DELETE', '/api/session'); me = null; location.hash = ''; show(); }));
  name.append(me.name, ' ', out);
  const id = Number(location.hash.slice(1));
  return attempt(() => (id ? showTicket(id) : showList()));
}

async function begin() {
  me = await call('GET', '/api/me').catch(() => null);
  await show();
}

addEventListener('hashchange', show);
begin();
~~~

You don't have to know much JavaScript to check the four things that matter:

- **`el` is the only way to make something visible.** Texts go in as `append` or `textContent`. Then `<b>` is three characters, and not bold.
- **`form` has a `key`.** A second click sends the same one. As soon as somebody types, it's another wish and gets a new key.
- **`submit.disabled` is only for the eyes.** It stops most double clicks. The key stops the rest.
- **In `load`, `mine !== turn`** throws away an answer that comes too late. Search for "printer", then quickly for "SN150000": the first answer may arrive last, and you'd see printers under a serial number.

### Step 3. A policy for the day when somebody forgets

<!-- edit: internal/web/web.go -->
~~~go
	"strconv"

	"desk/internal/desk"
	"desk/internal/password"
)
~~~
~~~go
	"strconv"
	"strings"

	"desk/internal/desk"
	"desk/internal/password"
	"desk/page"
)
~~~

<!-- edit: internal/web/web.go -->
~~~go
	mux := http.NewServeMux()
~~~
~~~go
	mux := http.NewServeMux()
	mux.Handle("GET /", http.FileServerFS(page.Files))
~~~

<!-- edit: internal/web/web.go -->
~~~go
	return http.NewCrossOriginProtection().Handler(mux)
~~~
~~~go
	return protect(http.NewCrossOriginProtection().Handler(mux))
}

// The page's scripts and styles come from its own files and nowhere else. Whatever gets into the text of the page doesn't run.
const policy = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'"

func protect(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", policy)
		h.Set("X-Content-Type-Options", "nosniff") // JSON stays JSON, even if it looks like a page
		h.Set("Referrer-Policy", "no-referrer")
		if strings.HasPrefix(r.URL.Path, "/api/") {
			h.Set("Cache-Control", "no-store") // the next person at this computer presses "back"
		}
		next.ServeHTTP(w, r)
	})
~~~

<!-- edit: internal/web/web.go -->
~~~go
	desk.ErrNotFound: 404, desk.ErrTaken: 409, errTooMany: 429,
~~~
~~~go
	desk.ErrNotFound: 404, desk.ErrTaken: 409, desk.ErrStale: 409, desk.ErrKey: 409, errTooMany: 429,
~~~

<!-- edit: internal/web/web.go -->
~~~go
	id, err := s.store.CreateTicket(r.Context(), who, in.Title, in.Body)
~~~
~~~go
	id, err := s.store.CreateTicket(r.Context(), who, r.Header.Get("Idempotency-Key"), in.Title, in.Body)
~~~

<!-- edit: internal/web/web.go -->
~~~go
	id, err := s.store.AddComment(r.Context(), who, ticket, in.Body)
~~~
~~~go
	id, err := s.store.AddComment(r.Context(), who, ticket, r.Header.Get("Idempotency-Key"), in.Body)
~~~

`default-src 'none'` forbids everything: scripts, styles, pictures, frames, connections. The rest of the line allows three things again, and only from this host. If a script does get into the text of the page, the browser won't run it. If one from your own files goes wrong, it can't send anything to another host.

### Step 4. Tests

The page itself is checked by a simple test: the words that turn text into code aren't in it.

<!-- file: page/page_test.go -->
~~~go
package page

import (
	"regexp"
	"testing"
)

// These turn text into HTML or code. The page needs none of them, so one of them is a mistake.
var dangerous = regexp.MustCompile(`innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\b|new Function|setHTMLUnsafe|srcdoc|javascript:|<script>|\bon\w+=`)

func TestThePageNeverMakesHTMLOutOfText(t *testing.T) {
	for _, name := range []string{"index.html", "app.js"} {
		text, err := Files.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		for _, found := range dangerous.FindAllString(string(text), -1) {
			t.Errorf("%s has %q", name, found)
		}
	}
}
~~~

<!-- file: internal/web/page_test.go -->
~~~go
package web

import (
	"fmt"
	"strings"
	"sync"
	"testing"
)

func TestThePageAndItsHeaders(t *testing.T) {
	s := start(t)
	for path, want := range map[string]string{"/": "<title>Help desk", "/app.js": "function el(", "/style.css": "body {"} {
		answer, err := s.Client().Get(s.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		answer.Body.Close()
		h := answer.Header
		if csp := h.Get("Content-Security-Policy"); !strings.Contains(csp, "default-src 'none'") || strings.Contains(csp, "unsafe") || h.Get("X-Content-Type-Options") != "nosniff" {
			t.Errorf("%s: %v", path, h)
		}
		if text := s.browser().want(200, "GET", path, nil); !strings.Contains(text, want) {
			t.Errorf("%s: %.80s", path, text)
		}
	}
	s.browser().want(404, "GET", "/page.go", nil)
}

func TestTwoClicksMakeOneTicket(t *testing.T) {
	s := start(t)
	ada, bob := s.member("ada", "customer"), s.member("bob", "customer")
	ticket := `{"title": "My printer", "body": "It's on fire."}`
	var all sync.WaitGroup
	for range 10 {
		all.Go(func() { ada.want(201, "POST", "/api/tickets", ticket, "Idempotency-Key", "one") })
	}
	all.Wait()
	bob.want(201, "POST", "/api/tickets", ticket, "Idempotency-Key", "one") // Bob's key is his own
	path := fmt.Sprintf("/api/tickets/%d", into[struct{ Tickets []struct{ ID int } }](t, ada.want(200, "GET", "/api/tickets", nil)).Tickets[0].ID)
	for range 10 {
		all.Go(func() {
			ada.want(201, "POST", path+"/comments", `{"body": "Hello?"}`, "Idempotency-Key", "two")
		})
	}
	all.Wait()
	ada.want(409, "POST", "/api/tickets", `{"title": "My phone", "body": "It rings."}`, "Idempotency-Key", "one")
	ada.want(409, "POST", path+"/comments", `{"body": "Something else"}`, "Idempotency-Key", "two")
	ada.want(400, "POST", "/api/tickets", ticket, "Idempotency-Key", strings.Repeat("x", 101))
	var tickets, comments, version int
	if err := s.pool.QueryRow(t.Context(), `SELECT (SELECT count(*) FROM tickets), (SELECT count(*) FROM comments), (SELECT max(version) FROM tickets)`).Scan(&tickets, &comments, &version); err != nil {
		t.Fatal(err)
	}
	if tickets != 2 || comments != 1 || version != 2 {
		t.Errorf("%d tickets, %d comments, version %d", tickets, comments, version)
	}
}

func TestTwoAgentsAtOnce(t *testing.T) {
	s := start(t)
	ada, agent := s.member("ada", "customer"), s.member("agent", "agent")
	path := fmt.Sprintf("/api/tickets/%d", into[struct{ ID int }](t, ada.want(201, "POST", "/api/tickets", `{"title": "My printer", "body": "It's on fire."}`)).ID)
	agent.want(200, "GET", path, nil)
	ada.want(201, "POST", path+"/comments", `{"body": "Now the desk is burning, too."}`)
	agent.want(409, "PATCH", path, `{"version": 1, "state": "solved"}`) // the agent hasn't seen the fire
	var all sync.WaitGroup
	var lock sync.Mutex
	seen := map[int]int{}
	for range 10 {
		all.Go(func() {
			status, _ := agent.send("PATCH", path, `{"version": 2, "state": "solved"}`)
			lock.Lock()
			seen[status]++
			lock.Unlock()
		})
	}
	all.Wait()
	if seen[200] != 1 || seen[409] != 9 {
		t.Errorf("ten changes of the same version: %v", seen)
	}
}
~~~

The older tests have to say a key or a version now:

<!-- edit: internal/desk/desk_test.go -->
~~~go
	id, err := store.CreateTicket(ctx, ada, "My printer", "It's on fire.")
~~~
~~~go
	id, err := store.CreateTicket(ctx, ada, "", "My printer", "It's on fire.")
~~~

<!-- edit: internal/desk/desk_test.go -->
~~~go
		if _, err := store.AddComment(ctx, step.author, id, "Hello"); err != nil {
~~~
~~~go
		if _, err := store.AddComment(ctx, step.author, id, "", "Hello"); err != nil {
~~~

<!-- edit: internal/desk/desk_test.go -->
~~~go
	ticket, err := store.CreateTicket(ctx, ada, "My printer", "It's on fire.")
~~~
~~~go
	ticket, err := store.CreateTicket(ctx, ada, "", "My printer", "It's on fire.")
~~~

<!-- edit: internal/desk/desk_test.go -->
~~~go
		"a ticket of nobody":        {func() (int64, error) { return store.CreateTicket(ctx, nobody, "t", "b") }, ErrNotFound},
		"a ticket without a title":  {func() (int64, error) { return store.CreateTicket(ctx, ada, "", "b") }, ErrInvalid},
		"a title that's too long":   {func() (int64, error) { return store.CreateTicket(ctx, ada, strings.Repeat("é", 201), "b") }, ErrInvalid},
		"a zero byte":               {func() (int64, error) { return store.CreateTicket(ctx, ada, "a\x00b", "b") }, ErrInvalid},
		"a comment on nothing":      {func() (int64, error) { return store.AddComment(ctx, ada, ticket+100, "b") }, ErrNotFound},
		"a comment of nobody":       {func() (int64, error) { return store.AddComment(ctx, nobody, ticket, "b") }, ErrNotFound},
		"a comment without a text":  {func() (int64, error) { return store.AddComment(ctx, ada, ticket, "") }, ErrInvalid},
		"the longest title is fine": {func() (int64, error) { return store.CreateTicket(ctx, ada, strings.Repeat("é", 200), "b") }, nil},
~~~
~~~go
		"a ticket of nobody":        {func() (int64, error) { return store.CreateTicket(ctx, nobody, "", "t", "b") }, ErrNotFound},
		"a ticket without a title":  {func() (int64, error) { return store.CreateTicket(ctx, ada, "", "", "b") }, ErrInvalid},
		"a title that's too long":   {func() (int64, error) { return store.CreateTicket(ctx, ada, "", strings.Repeat("é", 201), "b") }, ErrInvalid},
		"a zero byte":               {func() (int64, error) { return store.CreateTicket(ctx, ada, "", "a\x00b", "b") }, ErrInvalid},
		"a comment on nothing":      {func() (int64, error) { return store.AddComment(ctx, ada, ticket+100, "", "b") }, ErrNotFound},
		"a comment of nobody":       {func() (int64, error) { return store.AddComment(ctx, nobody, ticket, "", "b") }, ErrNotFound},
		"a comment without a text":  {func() (int64, error) { return store.AddComment(ctx, ada, ticket, "", "") }, ErrInvalid},
		"the longest title is fine": {func() (int64, error) { return store.CreateTicket(ctx, ada, "", strings.Repeat("é", 200), "b") }, nil},
~~~

<!-- edit: internal/desk/list_test.go -->
~~~go
			if _, err := store.CreateTicket(t.Context(), c.who, "new", "b"); err != nil {
~~~
~~~go
			if _, err := store.CreateTicket(t.Context(), c.who, "", "new", "b"); err != nil {
~~~

<!-- edit: internal/desk/list_test.go -->
~~~go
		id, err := store.CreateTicket(ctx, who, title, "Please help.")
~~~
~~~go
		id, err := store.CreateTicket(ctx, who, "", title, "Please help.")
~~~

<!-- edit: internal/desk/list_test.go -->
~~~go
	if _, err := store.AddComment(ctx, agent, ids["A 100% broken door"], "Is there a zebra?"); err != nil {
		t.Fatal(err)
	}
	if err := store.ChangeTicket(ctx, agent, ids["Bob's printer"], Change{Assignee: &agent.ID}); err != nil {
~~~
~~~go
	if _, err := store.AddComment(ctx, agent, ids["A 100% broken door"], "", "Is there a zebra?"); err != nil {
		t.Fatal(err)
	}
	if err := store.ChangeTicket(ctx, agent, ids["Bob's printer"], Change{Version: 1, Assignee: &agent.ID}); err != nil {
~~~

<!-- edit: internal/web/rights_test.go -->
~~~go
	"PATCH /api/tickets/{id}":         {`{"state": "solved"}`, 401, 404, 403, 200},
~~~
~~~go
	"PATCH /api/tickets/{id}":         {`{"version": 1, "state": "solved"}`, 401, 404, 403, 200},
~~~

<!-- edit: internal/web/rights_test.go -->
~~~go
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
~~~
~~~go
	agent.want(400, "PATCH", path, fmt.Sprintf(`{"version": 1, "assignee": %d}`, bobID)) // Bob is a customer
	agent.want(400, "PATCH", path, `{"version": 1, "customer": 1}`)
	agent.want(400, "PATCH", path, `{"version": 1, "state": "lost"}`)
	for _, change := range []struct{ in, want string }{
		{fmt.Sprintf(`{"version": 1, "assignee": %d}`, agentID), fmt.Sprintf(`"assignee":%d`, agentID)},
		{`{"version": 2, "state": "solved"}`, `"state":"solved"`},
	} {
		if text := agent.want(200, "PATCH", path, change.in); !strings.Contains(text, change.want) {
			t.Errorf("%s: %s", change.in, text)
		}
	}
	if text := agent.want(200, "PATCH", path, `{"version": 3, "assignee": 0}`); !strings.Contains(text, `"assignee":0`) || !strings.Contains(text, `"state":"solved"`) {
~~~

<!-- run: set -o pipefail && ops/lab.sh migrate && . ./.lab.env && go vet ./... && go test ./... | grep -v 'no test files' -->

~~~bash
ops/lab.sh migrate
. ./.lab.env
go vet ./...
go test ./... | grep -v 'no test files'
~~~

~~~text
$ ops/lab.sh migrate
desk: 007_twice
desk_empty: 007_twice
$ . ./.lab.env
$ go vet ./...
$ go test ./... | grep -v 'no test files'
ok  	desk/internal/desk	2.650s
ok  	desk/internal/password	(cached)
ok  	desk/internal/web	4.757s
ok  	desk/page	(cached)
~~~

### Step 5. Be a user

Start it, and open <http://localhost:8090> in Chrome or Firefox. Safari may not keep a `Secure` cookie from `localhost`, and then the login doesn't stay.

~~~bash
. ./.lab.env
go run ./cmd/desk
~~~

Make an account. Then try all of this:

1. Write a ticket with the title `<img src=x onerror="document.title='got you'">`. You should see exactly these characters, and the tab still says "Help desk".
2. Open the developer tools (F12), and in "Console" type `document.cookie`. It's empty, although you're logged in.
3. Click "Send" twice, as fast as you can. In the list there's one ticket.
4. In a private window, log in as `agent1@desk.test` with the password from lesson 02. Open the same ticket in both windows. As the customer, write a comment. Then, as the agent, press "Solved", without loading the page again. Read the message. Load the page, and try once more.

## Break it

**First, the page.** In `showTicket`, somebody thinks that comments should be allowed to have bold text:

<!-- run: set -o pipefail && . ./.lab.env && cp page/app.js run/app.bak && sed -i "s/el('p', { className: 'text' }, t.body)/el('p', { innerHTML: t.body })/" page/app.js && { ! go test ./page; } | grep app.js -->

~~~bash
. ./.lab.env
cp page/app.js run/app.bak
sed -i "s/el('p', { className: 'text' }, t.body)/el('p', { innerHTML: t.body })/" page/app.js
go test ./page | grep app.js
~~~

~~~text
$ . ./.lab.env
$ cp page/app.js run/app.bak
$ sed -i "s/el('p', { className: 'text' }, t.body)/el('p', { innerHTML: t.body })/" page/app.js
$ go test ./page | grep app.js
    page_test.go:18: app.js has "innerHTML"
~~~

The test notices. Look at it in the browser anyway, before you put it back: open a ticket whose *text* (not its title) is `<img src=x onerror="document.title='got you'">`. There's a broken picture now, so the text has become HTML. But the title of the tab hasn't changed, and the console says why: the policy forbids it.

Now take the policy away, too, and look again:

~~~bash
cp internal/web/web.go run/web-with-policy.bak
sed -i 's/h.Set("Content-Security-Policy", policy)//' internal/web/web.go
go run ./cmd/desk
~~~

"Got you." The person who wrote this ticket has run a program in the browser of the person who reads it. It could do everything that you can do on this page. If you're an agent, that's a lot.

<!-- run: cp run/app.bak page/app.js && { [ ! -f run/web-with-policy.bak ] || cp run/web-with-policy.bak internal/web/web.go; } -->

~~~bash
cp run/app.bak page/app.js
[ ! -f run/web-with-policy.bak ] || cp run/web-with-policy.bak internal/web/web.go
~~~

**Second, the version.** Without it, both agents get a "yes", and the second one overwrites the first:

<!-- run: set -o pipefail && . ./.lab.env && cp internal/desk/desk.go run/desk.bak && sed -i 's/WHERE id = $1 AND version = $2`/WHERE id = $1 AND $2::int IS NOT NULL`/' internal/desk/desk.go && { ! go test -run TwoAgents ./internal/web; } | grep page_test && cp run/desk.bak internal/desk/desk.go -->

~~~bash
. ./.lab.env
cp internal/desk/desk.go run/desk.bak
sed -i 's/WHERE id = $1 AND version = $2`/WHERE id = $1 AND $2::int IS NOT NULL`/' internal/desk/desk.go
go test -run TwoAgents ./internal/web | grep page_test
cp run/desk.bak internal/desk/desk.go
~~~

~~~text
$ . ./.lab.env
$ cp internal/desk/desk.go run/desk.bak
$ sed -i 's/WHERE id = $1 AND version = $2`/WHERE id = $1 AND $2::int IS NOT NULL`/' internal/desk/desk.go
$ go test -run TwoAgents ./internal/web | grep page_test
    page_test.go:64: PATCH /api/tickets/1: 200, not 409: {"id":1,"customer":1,"assignee":0,"title":"My printer","body":"It's on fire.","state":"solved","version":3,"createdAt":"2026-12-29T15:09:43.240419-08:00","updatedAt":"2026-12-29T15:09:43.262856-08:00","comments":[{"id":1,"author":"ada","body":"Now the desk is burning, too.","createdAt":"2026-12-29T15:09:43.251583-08:00"}]}
$ cp run/desk.bak internal/desk/desk.go
~~~

The agent has solved a ticket, and never saw that the desk was on fire, too.

## Check it

1. The page makes a new key when somebody types. What would go wrong if it made a new one for every click? And if it had one per page load?
2. `Referrer-Policy: no-referrer` is one of the headers. What would another site learn without it?
3. A framework like React puts texts in as text, all by itself. Why do applications with React still have XSS?

<details><summary>Answers</summary>

1. With a new key for every click, two clicks are two wishes, and you have two tickets. With one per page load, somebody sends a ticket, writes another one without reloading, and gets a 409: this key belongs to something else.
2. The address of the page that the link was on. Ours has the ticket's number behind a `#`, which browsers don't send. But many applications have more in the address, like a search for somebody's name.
3. Because there's always a way around it for "just this one place": `dangerouslySetInnerHTML`, or a library that draws formatted text, or a link whose address is `javascript:…`. That's why you want the policy behind it.

</details>

**Explain it:** Why is a check in the page never a protection? What does the policy do that `el` doesn't, and the other way round? Why does the agent have to say which version they've seen?

**Read.** MDN on [Content Security Policy](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/CSP). Find out what a *nonce* is for, and why our page doesn't need one.
