# 03 Decide what to do

## The problem

27 threats. If you try to stop all of them, you'll be busy for months, and the service will be hard to use. If you pick the ones that sound most frightening, you'll build against spies and leave the door open. And if you decide nothing, that's a decision, too, only nobody has made it.

A good security engineer isn't the one who says no to everything. It's the one who can say: "these four now, these two next month, and this one we accept, for this reason, until June".

## The mental model

- **Risk is how likely, times how bad.** Numbers from 1 to 3 are enough. They aren't measurements. They make you say aloud what you believe, so that somebody can disagree.
- **Likely** depends on the attacker. What does it cost them? A guess at a public door costs nothing, so it's a 3. A login that needs your own password file first is a 1.
- **Bad** depends on you. Somebody waits for a second: 1. One customer reads another one's jobs: 3, and maybe the end of the company.
- **There are four things that you can do with a risk.** Stop it. Make it smaller. Let somebody else carry it, like an insurance. Or **accept it**. Accepting is fine, if it has a reason, a name, and a **date on which somebody looks again**. Without the date, it's called forgetting.
- **Prefer a repair that stops several stories.** And look at what the repair itself makes possible. Each new part is a new thing to attack.

## The pattern

Rank by likely times bad. Stop the top, accept the rest in writing, and never without an end.

## Build it

### Step 1. Decisions in the model

<!-- edit: internal/threats/model.go -->
~~~go
	"strings"
~~~
~~~go
	"strings"
	"time"
~~~

<!-- edit: internal/threats/model.go -->
~~~go
// Threat is one thing that can go wrong.
~~~
~~~go
// Threat is one thing that can go wrong, and what we've decided about it.
~~~

<!-- edit: internal/threats/model.go -->
~~~go
	Story      string   `json:"story"` // who does what, and what do they get
~~~
~~~go
	Story      string   `json:"story"` // who does what, and what do they get
	Likelihood int      `json:"likelihood"`
	Impact     int      `json:"impact"`
	Decision   string   `json:"decision"` // stop or accept
	Tests      []string `json:"tests,omitempty"`
	Because    string   `json:"because,omitempty"`
	Owner      string   `json:"owner,omitempty"`
	Until      string   `json:"until,omitempty"`
~~~

<!-- edit: internal/threats/model.go -->
~~~go
func (m Model) Gaps() []string {
~~~
~~~go
func (m Model) Gaps(today time.Time) []string {
~~~

<!-- edit: internal/threats/model.go -->
~~~go
			say("%s: %q isn't a letter of STRIDE", threat.ID, threat.Letter)
		}
	}
~~~
~~~go
			say("%s: %q isn't a letter of STRIDE", threat.ID, threat.Letter)
		}
		if min(threat.Likelihood, threat.Impact) < 1 || max(threat.Likelihood, threat.Impact) > 3 {
			say("%s: likelihood and impact go from 1 to 3", threat.ID)
		}
		switch threat.Decision {
		case "stop":
			if len(threat.Tests) == 0 {
				say("%s: we say that we stop this, and no test shows it", threat.ID)
			}
		case "accept":
			until, err := time.Parse(time.DateOnly, threat.Until)
			switch {
			case strings.TrimSpace(threat.Because) == "" || strings.TrimSpace(threat.Owner) == "":
				say("%s: accepted, but by whom, and why?", threat.ID)
			case err != nil:
				say("%s: accepted until when? Write a date like 2027-06-30", threat.ID)
			case today.After(until):
				say("%s: accepted until %s. %s has to decide again", threat.ID, threat.Until, threat.Owner)
			}
		default:
			say("%s: decide: stop or accept", threat.ID)
		}
	}
~~~

<!-- edit: internal/threats/model.go -->
~~~go
		}
	}
	return found
}

// Diagram draws the model for a page that understands Mermaid.
~~~
~~~go
		}
	}
	return found
}

// Ranked gives the threats, the worst first.
func (m Model) Ranked() []Threat {
	threats := slices.Clone(m.Threats)
	slices.SortStableFunc(threats, func(a, b Threat) int { return b.Likelihood*b.Impact - a.Likelihood*a.Impact })
	return threats
}

// Diagram draws the model for a page that understands Mermaid.
~~~

<!-- edit: cmd/threats/main.go -->
~~~go
// threats facts | check | diagram: the threat model in threats/model.json, and the code around it.
~~~
~~~go
// threats facts | check | rank | diagram: the threat model in threats/model.json, and the code around it.
~~~

<!-- edit: cmd/threats/main.go -->
~~~go
	"os"
~~~
~~~go
	"os"
	"time"
~~~

<!-- edit: cmd/threats/main.go -->
~~~go
	if len(os.Args) != 2 {
		log.Fatal("usage: threats facts | check | diagram")
	}
~~~
~~~go
	if len(os.Args) != 2 {
		log.Fatal("usage: threats facts | check | rank | diagram")
	}
~~~

<!-- edit: cmd/threats/main.go -->
~~~go
	case "diagram":
		fmt.Print(model.Diagram())
	case "check":
		found := append(model.Drift(facts), model.Gaps()...)
~~~
~~~go
	case "rank":
		for _, t := range model.Ranked() {
			fmt.Printf("%d  %-4s %-7s %s\n", t.Likelihood*t.Impact, t.ID, t.Decision, t.Story)
		}
	case "diagram":
		fmt.Print(model.Diagram())
	case "check":
		found := append(model.Drift(facts), model.Gaps(time.Now())...)
~~~

<!-- edit: cmd/threats/main.go -->
~~~go
		log.Fatal("usage: threats facts | check | diagram")
~~~
~~~go
		log.Fatal("usage: threats facts | check | rank | diagram")
~~~

Now decide yourself. For each threat: how likely, how bad, and what do you do? Then look at ours. You'll disagree with some of them. Good. Change the numbers, and write down why:

<!-- file: threats/model.json -->
~~~json
{
  "elements": [
    {"name": "client program", "kind": "process", "zone": "outside"},
    {"name": "issuer", "kind": "process", "zone": "server"},
    {"name": "jobs API", "kind": "process", "zone": "server"},
    {"name": "PostgreSQL", "kind": "store", "zone": "data"},
    {"name": "Redis", "kind": "store", "zone": "data"},
    {"name": "operator", "kind": "person", "zone": "operations"},
    {"name": "log", "kind": "store", "zone": "operations"}
  ],
  "flows": [
    {"id": "F1", "from": "client program", "to": "issuer", "carries": "client ID and secret; back comes a token",
      "facts": ["route POST /token", "route GET /jwks.json"],
      "nothing": {
        "T": "The secret and the token stay on this machine: the server only listens on 127.0.0.1. Decide again before it listens anywhere else.",
        "E": "The role comes from the operator's file. A request has no field for it."
      }},
    {"id": "F2", "from": "client program", "to": "jobs API", "carries": "token, job ID, job",
      "facts": ["route GET /jobs/{id}", "route POST /jobs", "listens tcp"]},
    {"id": "F3", "from": "jobs API", "to": "PostgreSQL", "carries": "tenant, creator, job",
      "facts": ["dials postgres", "env TENANT_DB_URL", "grant INSERT on tenant_lab.jobs to tenant_api", "grant SELECT on tenant_lab.jobs to tenant_api", "grant USAGE on SCHEMA tenant_lab to tenant_api"],
      "nothing": {
        "T": "tenant_api has no UPDATE and no DELETE. A job can't be changed after it's written."
      }},
    {"id": "F4", "from": "jobs API", "to": "Redis", "carries": "tenant's budget",
      "facts": ["dials redis", "env TENANT_REDIS_URL", "env TENANT_QUOTA_MODE"],
      "nothing": {
        "R": "Budgets aren't evidence for anything. They're gone after a few seconds.",
        "I": "There's a number for each customer in there, and nothing that they wrote."
      }},
    {"id": "F5", "from": "operator", "to": "issuer", "carries": "client secrets, addresses, passwords",
      "facts": ["env TENANT_CREDENTIALS_FILE", "env TENANT_LAB_ADDR"],
      "nothing": {
        "S": "Whoever can start the server on this machine is the operator. There's nobody else to pretend to be.",
        "D": "A broken file stops the server at its start, before anybody uses it.",
        "E": "The operator already has all rights that the server can give."
      }},
    {"id": "F6", "from": "jobs API", "to": "log", "carries": "refused requests",
      "nothing": {
        "S": "Only the server writes to its own output.",
        "R": "The log is the evidence. Who protects it from the operator is a question for the audit log in the storage track.",
        "E": "Nothing reads the log and acts on it."
      }}
  ],
  "threats": [
    {"id": "T1", "flow": "F1", "letter": "S", "story": "Somebody guesses a client's secret and gets its tokens", "likelihood": 3, "impact": 3, "decision": "stop", "tests": ["internal/api.TestRefusalsAreLimited"]},
    {"id": "T2", "flow": "F1", "letter": "R", "story": "Somebody tries secrets all night, and in the morning nobody knows", "likelihood": 3, "impact": 2, "decision": "stop", "tests": ["internal/api.TestRefusalsAreWrittenDown"]},
    {"id": "T3", "flow": "F1", "letter": "I", "story": "An attacker tells a wrong ID from a wrong secret", "likelihood": 1, "impact": 1, "decision": "accept", "because": "Both get the same answer. The time differs by less than the network does.", "owner": "Ada", "until": "2027-12-31"},
    {"id": "T4", "flow": "F1", "letter": "D", "story": "A flood of wrong secrets keeps the issuer busy", "likelihood": 3, "impact": 2, "decision": "stop", "tests": ["internal/api.TestRefusalsAreLimited", "internal/api.TestGuardForgets"]},
    {"id": "T5", "flow": "F2", "letter": "S", "story": "Somebody forges a token, or uses an old one", "likelihood": 3, "impact": 3, "decision": "stop", "tests": ["internal/identity.TestTokenBoundary", "internal/identity.TestKeyRotation"]},
    {"id": "T6", "flow": "F2", "letter": "S", "story": "Somebody steals a token and uses it until it ends", "likelihood": 2, "impact": 3, "decision": "accept", "because": "It ends after five minutes. To revoke it earlier, each request would have to ask a list. We'll build that in part 03.", "owner": "Ada", "until": "2027-12-31"},
    {"id": "T7", "flow": "F2", "letter": "T", "story": "A request names another customer in its body", "likelihood": 3, "impact": 3, "decision": "stop", "tests": ["internal/api.TestCallerCantChooseTheTenant"]},
    {"id": "T8", "flow": "F2", "letter": "R", "story": "A writer creates a job and says that it was somebody else", "likelihood": 2, "impact": 3, "decision": "stop", "tests": ["internal/api.TestCreatorIsRecorded"]},
    {"id": "T9", "flow": "F2", "letter": "I", "story": "One customer reads another one's job", "likelihood": 3, "impact": 3, "decision": "stop", "tests": ["internal/api.TestCallerCantChooseTheTenant", "internal/api.TestLive"]},
    {"id": "T10", "flow": "F2", "letter": "D", "story": "One customer sends so much that the others wait", "likelihood": 3, "impact": 2, "decision": "stop", "tests": ["internal/api.TestLive"]},
    {"id": "T11", "flow": "F2", "letter": "D", "story": "One user takes the whole budget of their own company", "likelihood": 2, "impact": 2, "decision": "accept", "because": "It's their company, and it's over after a second. We'll look again when a customer complains.", "owner": "Ada", "until": "2027-12-31"},
    {"id": "T12", "flow": "F2", "letter": "E", "story": "A reader creates jobs", "likelihood": 3, "impact": 2, "decision": "stop", "tests": ["internal/api.TestReaderCantCreate"]},
    {"id": "T13", "flow": "F3", "letter": "S", "story": "Another program on this machine logs in as tenant_api", "likelihood": 1, "impact": 3, "decision": "accept", "because": "It would need the password from .lab.env, which only the operator can read.", "owner": "Ada", "until": "2027-12-31"},
    {"id": "T14", "flow": "F3", "letter": "R", "story": "Somebody with the database password writes jobs under any name", "likelihood": 1, "impact": 3, "decision": "accept", "because": "The database believes the API about who created a job. Only the API and the operator have the password.", "owner": "Ada", "until": "2027-12-31"},
    {"id": "T15", "flow": "F3", "letter": "I", "story": "A forgotten WHERE shows one customer's rows to another", "likelihood": 2, "impact": 3, "decision": "stop", "tests": ["internal/api.TestLive"]},
    {"id": "T16", "flow": "F3", "letter": "D", "story": "Slow questions use up all connections", "likelihood": 2, "impact": 2, "decision": "accept", "because": "Each request gives up after two seconds. There's one question, and it has an index.", "owner": "Ada", "until": "2027-12-31"},
    {"id": "T17", "flow": "F3", "letter": "E", "story": "A hole in the API becomes a hole in the whole database", "likelihood": 2, "impact": 3, "decision": "stop", "tests": ["internal/api.TestLive"]},
    {"id": "T18", "flow": "F4", "letter": "S", "story": "Another program talks to Redis as if it were the API", "likelihood": 2, "impact": 2, "decision": "stop", "tests": ["internal/quota.TestRedisNeedsAPassword"]},
    {"id": "T19", "flow": "F4", "letter": "T", "story": "Somebody deletes a budget and starts again", "likelihood": 3, "impact": 2, "decision": "stop", "tests": ["internal/quota.TestRedisNeedsAPassword"]},
    {"id": "T20", "flow": "F4", "letter": "D", "story": "Redis hangs, and all requests wait for it", "likelihood": 2, "impact": 2, "decision": "stop", "tests": ["internal/api.TestLive"]},
    {"id": "T21", "flow": "F4", "letter": "E", "story": "Whoever has the Redis password can run scripts in there", "likelihood": 1, "impact": 2, "decision": "accept", "because": "Redis keeps nothing but budgets. It must not share a machine with anything that's worth more.", "owner": "Ada", "until": "2027-12-31"},
    {"id": "T22", "flow": "F5", "letter": "T", "story": "Somebody changes the clients file and becomes a writer", "likelihood": 1, "impact": 3, "decision": "accept", "because": "lab.sh makes it readable for the operator only. The server doesn't check that yet.", "owner": "Ada", "until": "2027-12-31"},
    {"id": "T23", "flow": "F5", "letter": "R", "story": "An operator adds a client, and nobody knows who it was", "likelihood": 2, "impact": 2, "decision": "accept", "because": "There's one operator. With two, this file belongs into a reviewed repository, without the secrets.", "owner": "Ada", "until": "2027-12-31"},
    {"id": "T24", "flow": "F5", "letter": "I", "story": "The secrets show up in a process list, a backup or a repository", "likelihood": 2, "impact": 3, "decision": "accept", "because": "They're in files that only the operator can read, and .gitignore names them. Part 03 replaces them by identities.", "owner": "Ada", "until": "2027-12-31"},
    {"id": "T25", "flow": "F6", "letter": "T", "story": "A caller writes a false line into the log", "likelihood": 2, "impact": 2, "decision": "stop", "tests": ["internal/api.TestRefusalsAreWrittenDown"]},
    {"id": "T26", "flow": "F6", "letter": "I", "story": "A secret or a token ends up in the log", "likelihood": 2, "impact": 3, "decision": "stop", "tests": ["internal/api.TestRefusalsAreWrittenDown"]},
    {"id": "T27", "flow": "F6", "letter": "D", "story": "A flood of refused requests fills the disk with lines", "likelihood": 3, "impact": 2, "decision": "stop", "tests": ["internal/api.TestRefusalsAreWrittenDown"]}
  ]
}
~~~

<!-- run: go run ./cmd/threats rank | head -14 -->

~~~bash
go run ./cmd/threats rank | head -14
~~~

~~~text
$ go run ./cmd/threats rank | head -14
9  T1   stop    Somebody guesses a client's secret and gets its tokens
9  T5   stop    Somebody forges a token, or uses an old one
9  T7   stop    A request names another customer in its body
9  T9   stop    One customer reads another one's job
6  T2   stop    Somebody tries secrets all night, and in the morning nobody knows
6  T4   stop    A flood of wrong secrets keeps the issuer busy
6  T6   accept  Somebody steals a token and uses it until it ends
6  T8   stop    A writer creates a job and says that it was somebody else
6  T10  stop    One customer sends so much that the others wait
6  T12  stop    A reader creates jobs
6  T15  stop    A forgotten WHERE shows one customer's rows to another
6  T17  stop    A hole in the API becomes a hole in the whole database
6  T19  stop    Somebody deletes a budget and starts again
6  T24  accept  The secrets show up in a process list, a backup or a repository
signal: broken pipe
~~~

Look at T5 and T7. They're at the top, and the Tenancy unit had already stopped them. They stay in the list, because "stopped" is only true until somebody changes the code. And T11, one user who takes the budget of the whole company: we *accept* that one, although our attack worked. Would you?

### Step 2. Who did it?

T8 is the cheapest repair. The token already says who's asking, and we threw it away:

<!-- edit: db/schema.sql -->
~~~sql
    name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
~~~
~~~sql
    name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
~~~

<!-- edit: internal/jobs/store.go -->
~~~go
func (s Store) Create(ctx context.Context, tenant string, job Job) error {
~~~
~~~go
// Create stores a job, and who asked for it. The database adds the time.
func (s Store) Create(ctx context.Context, tenant, by string, job Job) error {
~~~

<!-- edit: internal/jobs/store.go -->
~~~go
	if _, err := tx.Exec(ctx, "INSERT INTO tenant_lab.jobs (tenant, id, name) VALUES ($1, $2, $3)",
		tenant, job.ID, job.Name); err != nil {
~~~
~~~go
	if _, err := tx.Exec(ctx, "INSERT INTO tenant_lab.jobs (tenant, id, name, created_by) VALUES ($1, $2, $3, $4)",
		tenant, job.ID, job.Name, by); err != nil {
~~~

<!-- edit: internal/api/api.go -->
~~~go
	Create(context.Context, string, jobs.Job) error
~~~
~~~go
	Create(ctx context.Context, tenant, by string, job jobs.Job) error
~~~

<!-- edit: internal/api/api.go -->
~~~go
	err = s.Store.Create(r.Context(), p.Tenant, job)
~~~
~~~go
	err = s.Store.Create(r.Context(), p.Tenant, p.Subject, job)
~~~

The name comes from the token, and never from the request. If the caller could send it, it would prove nothing. And `created_at` comes from the database, so that there's only one clock.

The unit's live test needs the new column. While you're there, repair something else. It creates a job with the name `created`, so it passes once, and fails the second time on the same database. Nobody noticed, because it always got a new one. But a test that proves something every day must work every day:

<!-- edit: internal/api/live_test.go -->
~~~go
	store := jobs.Store{Pool: pool}
~~~
~~~go
	store := jobs.Store{Pool: pool}
	run := strconv.FormatInt(time.Now().UnixNano(), 36) // a name of its own for each run, so that the test works twice
~~~

<!-- edit: internal/api/live_test.go -->
~~~go
		check("POST", "/jobs", acme, `{"id":"created","name":"writer only"}`, 403, "")
~~~
~~~go
		check("POST", "/jobs", acme, `{"id":"`+run+`","name":"writer only"}`, 403, "")
~~~

<!-- edit: internal/api/live_test.go -->
~~~go
		check("POST", "/jobs", writer, `{"id":"created","name":"valid","tenant":"blue"}`, 400, "")
		check("POST", "/jobs", writer, `{"id":"created","name":"Acme created"}`, 201, "")
		check("GET", "/jobs/created", writer, "", 200, "Acme created")
		check("GET", "/jobs/created", blue, "", 404, "")
~~~
~~~go
		check("POST", "/jobs", writer, `{"id":"`+run+`","name":"valid","tenant":"blue"}`, 400, "")
		check("POST", "/jobs", writer, `{"id":"`+run+`","name":"Acme created"}`, 201, "")
		check("GET", "/jobs/"+run, writer, "", 200, "Acme created")
		check("GET", "/jobs/"+run, blue, "", 404, "")
~~~

<!-- edit: internal/api/live_test.go -->
~~~go
		_, err = pool.Exec(ctx, "INSERT INTO tenant_lab.jobs (tenant, id, name) VALUES ('acme', 'unscoped', 'fixture')")
~~~
~~~go
		_, err = pool.Exec(ctx, "INSERT INTO tenant_lab.jobs (tenant, id, name, created_by) VALUES ('acme', 'unscoped', 'fixture', 'nobody')")
~~~

<!-- edit: internal/api/live_test.go -->
~~~go
			return quota.Shared{Client: redisClient, Prefix: "gate:quota:", Burst: 2, Interval: time.Minute}
~~~
~~~go
			return quota.Shared{Client: redisClient, Prefix: "gate:quota:" + run + ":", Burst: 2, Interval: time.Minute}
~~~

<!-- edit: internal/api/live_test.go -->
~~~go
		endpoint := start(t, quota.Shared{Client: redisClient, Prefix: "gate:outage:", Burst: 2, Interval: time.Minute})
~~~
~~~go
		endpoint := start(t, quota.Shared{Client: redisClient, Prefix: "gate:outage:" + run + ":", Burst: 2, Interval: time.Minute})
~~~

### Step 3. A password for the counter

<!-- edit: internal/quota/redis.go -->
~~~go
	}
	opts.DialTimeout = 300 * time.Millisecond
~~~
~~~go
	}
	if opts.Password == "" {
		return nil, errors.New("Redis needs a password: whoever can write there sets everybody's budget")
	}
	opts.DialTimeout = 300 * time.Millisecond
~~~

<!-- file: internal/quota/redis_test.go -->
~~~go
package quota

import "testing"

func TestRedisNeedsAPassword(t *testing.T) {
	if client, err := OpenRedis("redis://127.0.0.1:6379/0"); err == nil {
		client.Close()
		t.Error("an open Redis was accepted")
	}
	client, err := OpenRedis("redis://:lab@127.0.0.1:6379/0")
	if err != nil {
		t.Fatal(err)
	}
	client.Close()
}
~~~

<!-- edit: ops/lab.sh -->
~~~bash
admin=$(secret) api=$(secret)
docker run -d --name security-pg -e POSTGRES_PASSWORD="$admin" -e POSTGRES_DB=tenancy -p 127.0.0.1::5432 postgres:17 > /dev/null
docker run -d --name security-redis -p 127.0.0.1::6379 redis:8 > /dev/null
~~~
~~~bash
admin=$(secret) api=$(secret) redis=$(secret)
docker run -d --name security-pg -e POSTGRES_PASSWORD="$admin" -e POSTGRES_DB=tenancy -p 127.0.0.1::5432 postgres:17 > /dev/null
docker run -d --name security-redis -e PASSWORD="$redis" -p 127.0.0.1::6379 redis:8 sh -c 'exec redis-server --requirepass "$PASSWORD"' > /dev/null
~~~

<!-- edit: ops/lab.sh -->
~~~bash
    echo "INSERT INTO tenant_lab.jobs (tenant, id, name) VALUES ('acme', 'shared', 'Acme fixture'), ('blue', 'shared', 'Blue fixture'), ('blue', 'blue-only', 'Blue only');"
~~~
~~~bash
    echo "INSERT INTO tenant_lab.jobs (tenant, id, name, created_by) VALUES ('acme', 'shared', 'Acme fixture', 'lab'), ('blue', 'shared', 'Blue fixture', 'lab'), ('blue', 'blue-only', 'Blue only', 'lab');"
~~~

<!-- edit: ops/lab.sh -->
~~~bash
export TENANT_REDIS_URL="redis://$(docker port security-redis 6379/tcp)/0"
~~~
~~~bash
export TENANT_REDIS_URL="redis://:$redis@$(docker port security-redis 6379/tcp)/0"
~~~

The server doesn't only *use* a password. It refuses to start without one. A rule that lives in a script is gone when somebody writes a new script.

### Step 4. Slow down whoever is refused, and write it down

T1, T2, T4 and T27 pull in different directions. We want to notice every refusal. But if each one writes a line, then the attacker decides how large our log gets. And we want to block an address that guesses, but remembering addresses costs memory, and an attacker can have many of them. This does all of it with a limit on everything:

<!-- file: internal/api/guard.go -->
~~~go
package api

import (
	"log/slog"
	"net"
	"net/http"
	"strconv"
	"sync"
	"time"
)

// Guard stops an address that has been refused too often, before anybody checks its next guess.
// It also writes the refusals down, but never more than a few lines for each address.
type Guard struct {
	Limit  int // refusals in one window
	Window time.Duration
	Most   int // addresses that we remember. An attacker can have many, and our memory must not grow with them
	Now    func() time.Time

	mu   sync.Mutex
	seen map[string]*refusals
}

type refusals struct {
	count int
	until time.Time
}

func (g *Guard) Wrap(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		address, _, err := net.SplitHostPort(r.RemoteAddr)
		if err != nil {
			address = r.RemoteAddr
		}
		if wait := g.blocked(address); wait > 0 {
			w.Header().Set("Retry-After", strconv.Itoa(int(wait/time.Second)+1))
			http.Error(w, "too many refused requests", http.StatusTooManyRequests)
			return
		}
		answer := &watched{ResponseWriter: w, status: http.StatusOK}
		next.ServeHTTP(answer, r)
		if answer.status == http.StatusUnauthorized || answer.status == http.StatusForbidden {
			g.refused(address, r, answer.status)
		}
	})
}

func (g *Guard) blocked(address string) time.Duration {
	g.mu.Lock()
	defer g.mu.Unlock()
	if entry := g.seen[address]; entry != nil && entry.count >= g.Limit {
		return max(0, entry.until.Sub(g.Now()))
	}
	return 0
}

func (g *Guard) refused(address string, r *http.Request, status int) {
	now := g.Now()
	g.mu.Lock()
	defer g.mu.Unlock()
	entry := g.seen[address]
	if entry == nil || !now.Before(entry.until) {
		if g.seen == nil || (entry == nil && len(g.seen) >= g.Most) {
			g.forget(now)
		}
		entry = &refusals{until: now.Add(g.Window)}
		g.seen[address] = entry
	}
	entry.count++
	switch {
	case entry.count == g.Limit:
		slog.Warn("refused too often, and blocked", "address", address, "count", entry.count, "until", entry.until.UTC().Format(time.RFC3339))
	case entry.count <= 3:
		// The route's pattern, not the path: a path is chosen by the caller, and may have anything in it.
		slog.Warn("refused", "address", address, "status", status, "route", r.Pattern)
	}
}

// forget makes room: first what's over, and if that isn't enough, everything. Nobody is locked out by a full table.
func (g *Guard) forget(now time.Time) {
	for address, entry := range g.seen {
		if !now.Before(entry.until) {
			delete(g.seen, address)
		}
	}
	if g.seen == nil || len(g.seen) >= g.Most {
		g.seen = make(map[string]*refusals)
	}
}

type watched struct {
	http.ResponseWriter
	status int
}

func (w *watched) WriteHeader(status int) {
	w.status = status
	w.ResponseWriter.WriteHeader(status)
}
~~~

<!-- edit: cmd/tenant-lab/main.go -->
~~~go
	server := &http.Server{Handler: mux, ReadHeaderTimeout: 2 * time.Second, ReadTimeout: 3 * time.Second,
~~~
~~~go
	guard := &api.Guard{Limit: 20, Window: 10 * time.Second, Most: 10_000, Now: time.Now}
	server := &http.Server{Handler: guard.Wrap(mux), ReadHeaderTimeout: 2 * time.Second, ReadTimeout: 3 * time.Second,
~~~

<!-- file: internal/api/boundary_test.go -->
~~~go
package api

import (
	"bytes"
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"switchyard/tenantlab/internal/identity"
	"switchyard/tenantlab/internal/jobs"
	"switchyard/tenantlab/internal/quota"
)

// memory is a store that remembers who asked for what.
type memory struct {
	jobs map[string]jobs.Job
	by   map[string]string
}

func (m memory) Get(_ context.Context, tenant, id string) (jobs.Job, error) {
	if job, ok := m.jobs[tenant+"/"+id]; ok {
		return job, nil
	}
	return jobs.Job{}, pgx.ErrNoRows
}

func (m memory) Create(_ context.Context, tenant, by string, job jobs.Job) error {
	m.jobs[tenant+"/"+job.ID], m.by[tenant+"/"+job.ID] = job, by
	return nil
}

type bench struct {
	handler http.Handler
	store   memory
	token   func(subject, tenant, role string) string
	clock   *time.Time
}

func newBench(t *testing.T) bench {
	t.Helper()
	clock := time.Date(2027, 1, 4, 9, 0, 0, 0, time.UTC)
	now := func() time.Time { return clock }
	issuer := identity.NewIssuer("trainer", "jobs")
	if err := issuer.Stage("one"); err != nil {
		t.Fatal(err)
	}
	if err := issuer.Activate("one"); err != nil {
		t.Fatal(err)
	}
	keys, err := issuer.JWKS()
	if err != nil {
		t.Fatal(err)
	}
	verifier := identity.NewVerifier("trainer", "jobs")
	if err := verifier.ReplaceJWKS(keys); err != nil {
		t.Fatal(err)
	}
	store := memory{jobs: map[string]jobs.Job{"blue/secret": {ID: "secret", Name: "Blue's plans"}}, by: map[string]string{}}
	routes := Server{Verify: verifier, Store: store, Quota: quota.NewLocal([]string{"acme", "blue"}, 1000, time.Second, now), Now: now}.Routes()
	guard := &Guard{Limit: 20, Window: 10 * time.Second, Most: 100, Now: now}
	token := func(subject, tenant, role string) string {
		token, err := issuer.Issue(identity.Principal{Subject: subject, Tenant: tenant, Role: role}, clock)
		if err != nil {
			t.Fatal(err)
		}
		return token
	}
	return bench{guard.Wrap(routes), store, token, &clock}
}

func (b bench) send(address, method, path, token, body string) *httptest.ResponseRecorder {
	request := httptest.NewRequest(method, path, strings.NewReader(body))
	request.RemoteAddr = address + ":4000"
	request.Header.Set("Authorization", "Bearer "+token)
	answer := httptest.NewRecorder()
	b.handler.ServeHTTP(answer, request)
	return answer
}

func TestCallerCantChooseTheTenant(t *testing.T) {
	b := newBench(t)
	acme := b.token("acme-write", "acme", "writer")
	if got := b.send("10.0.0.1", "GET", "/jobs/secret", acme, ""); got.Code != http.StatusNotFound {
		t.Errorf("Acme reads Blue's job: %d %s", got.Code, got.Body)
	}
	if got := b.send("10.0.0.1", "POST", "/jobs", acme, `{"id":"x","name":"x","tenant":"blue"}`); got.Code != http.StatusBadRequest {
		t.Errorf("a tenant in the body: %d, want 400", got.Code)
	}
}

func TestReaderCantCreate(t *testing.T) {
	b := newBench(t)
	if got := b.send("10.0.0.1", "POST", "/jobs", b.token("acme-view", "acme", "reader"), `{"id":"x","name":"x"}`); got.Code != http.StatusForbidden || len(b.store.by) != 0 {
		t.Errorf("a reader creates a job: %d, and the store has %v", got.Code, b.store.by)
	}
}

func TestCreatorIsRecorded(t *testing.T) {
	b := newBench(t)
	if got := b.send("10.0.0.1", "POST", "/jobs", b.token("acme-write", "acme", "writer"), `{"id":"nightly","name":"Report"}`); got.Code != http.StatusCreated {
		t.Fatalf("create: %d %s", got.Code, got.Body)
	}
	if by := b.store.by["acme/nightly"]; by != "acme-write" {
		t.Errorf("the job was created by %q, and the token says acme-write", by)
	}
}

func TestRefusalsAreLimited(t *testing.T) {
	b := newBench(t)
	for i := range 20 {
		if got := b.send("10.0.0.9", "GET", "/jobs/secret", "guess", ""); got.Code != http.StatusUnauthorized {
			t.Fatalf("guess %d: %d, want 401", i+1, got.Code)
		}
	}
	good := b.token("acme-view", "acme", "reader")
	if got := b.send("10.0.0.9", "GET", "/jobs/secret", good, ""); got.Code != http.StatusTooManyRequests || got.Header().Get("Retry-After") == "" {
		t.Errorf("the 21st request: %d, want 429 with Retry-After", got.Code)
	}
	if got := b.send("10.0.0.1", "GET", "/jobs/secret", good, ""); got.Code != http.StatusNotFound {
		t.Errorf("somebody at another address: %d, want 404", got.Code)
	}
	*b.clock = b.clock.Add(11 * time.Second)
	if got := b.send("10.0.0.9", "GET", "/jobs/secret", good, ""); got.Code != http.StatusNotFound {
		t.Errorf("after the window: %d, want 404", got.Code)
	}
}

func TestGuardForgets(t *testing.T) {
	clock := time.Now()
	guard := &Guard{Limit: 20, Window: time.Minute, Most: 50, Now: func() time.Time { return clock }}
	request := httptest.NewRequest("GET", "/", nil)
	for i := range 5000 {
		guard.refused(strings.Repeat("x", i%5)+string(rune('a'+i%26))+time.Duration(i).String(), request, 401)
	}
	if len(guard.seen) > 50 {
		t.Errorf("the guard remembers %d addresses, and may remember 50", len(guard.seen))
	}
}

func TestRefusalsAreWrittenDown(t *testing.T) {
	var log bytes.Buffer
	before := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&log, nil)))
	defer slog.SetDefault(before)
	b := newBench(t)
	for range 500 {
		b.send("10.0.0.9", "GET", "/jobs/%0aFAKE%20LINE", "s3cret-guess", "")
	}
	lines := strings.Count(log.String(), "\n")
	if lines < 2 || lines > 5 || !strings.Contains(log.String(), "10.0.0.9") {
		t.Errorf("500 refusals left %d lines:\n%s", lines, log.String())
	}
	if strings.Contains(log.String(), "s3cret") || strings.Contains(log.String(), "FAKE") {
		t.Errorf("the log has something that the caller chose:\n%s", log.String())
	}
}
~~~

Three decisions in there are worth a discussion:

- **It writes the route's pattern, not its path.** The path is chosen by the caller. With a line break in it, they could write a line into your log that looks like yours. That's T25.
- **When the table of addresses is full, it forgets.** It could also refuse everybody who's new. Then an attacker with 10,000 addresses could lock out all your customers, and the guard itself would be the attack.
- **It blocks an address, and not an account.** If ten wrong guesses blocked the *account*, then anybody could lock out Acme by guessing badly. But a whole office may share one address. There's no choice without a price here. We've chosen ten seconds.

### Step 5. The same attacks again

<!-- run: set -o pipefail && ops/lab.sh start && . ./.lab.env && go vet ./... && go test -count=1 ./... 2>&1 | grep -v 'no test files' && go build -o bin/tenant-lab ./cmd/tenant-lab && { (bin/tenant-lab 2> bin/server.log & echo $! > bin/pid); sleep 1; } && python3 ops/attack.py && kill $(cat bin/pid) && cut -c21- bin/server.log -->

~~~bash
ops/lab.sh start && . ./.lab.env
go vet ./... && go test -count=1 ./... 2>&1 | grep -v 'no test files'
go build -o bin/tenant-lab ./cmd/tenant-lab
(bin/tenant-lab 2> bin/server.log & echo $! > bin/pid); sleep 1
python3 ops/attack.py
kill $(cat bin/pid)
cut -c21- bin/server.log
~~~

~~~text
$ ops/lab.sh start && . ./.lab.env
the lab is ready: . ./.lab.env
$ go vet ./... && go test -count=1 ./... 2>&1 | grep -v 'no test files'
ok  	switchyard/tenantlab/internal/api	1.032s
ok  	switchyard/tenantlab/internal/identity	0.043s
ok  	switchyard/tenantlab/internal/quota	0.023s
$ go build -o bin/tenant-lab ./cmd/tenant-lab
$ (bin/tenant-lab 2> bin/server.log & echo $! > bin/pid); sleep 1
$ python3 ops/attack.py
1. a reader has used up the budget. The writer of the same company gets 429
2. delete the budget in Redis: NOAUTH Authentication required. | now the writer gets 429
3. who created this job? acme|nightly|Nightly report|acme-write|2026-12-28 11:15:45.46515+00
4. guess a secret 800 times: 20 times 401, 780 times 429, in 1.4 s
5. forge a token 800 times: 800 times 429, in 1.4 s
$ kill $(cat bin/pid)
$ cut -c21- bin/server.log
tenant lab listening on 127.0.0.1:8099
WARN refused address=127.0.0.1 status=401 route="POST /token"
WARN refused address=127.0.0.1 status=401 route="POST /token"
WARN refused address=127.0.0.1 status=401 route="POST /token"
WARN refused too often, and blocked address=127.0.0.1 count=20 until=2026-12-28T11:15:55Z
~~~

Compare it with lesson 02, line by line:

1. A reader still uses up the company's budget. We've accepted that, so nothing has changed. An attack that still works because you've *decided* so is a different thing from one that surprises you.
2. Redis wants a password now.
3. The job says who made it, and when.
4. Twenty guesses were checked. The other 780 were turned away before anybody looked at the secret.
5. Not a single forged token was looked at. The address was still blocked from the guessing.

And the log has the whole story in four lines: who, what, and since when it's blocked. The time isn't much shorter, because a refusal is quick in both cases. But 1,580 times, the server didn't have to check a secret or a signature.

## Break it

What if we had trusted the caller for the name? It's the kind of repair that looks finished:

<!-- run: cp internal/api/api.go /tmp/api.go && sed -i 's|p.Tenant, p.Subject, job)|p.Tenant, r.Header.Get("X-User"), job)|' internal/api/api.go && { go test -count=1 -run 'TestCreatorIsRecorded' ./internal/api 2>&1 | grep -v '^FAIL' || true; } && cp /tmp/api.go internal/api/api.go -->

~~~bash
cp internal/api/api.go /tmp/api.go
sed -i 's|p.Tenant, p.Subject, job)|p.Tenant, r.Header.Get("X-User"), job)|' internal/api/api.go
go test -count=1 -run 'TestCreatorIsRecorded' ./internal/api 2>&1 | grep -v '^FAIL' || true
cp /tmp/api.go internal/api/api.go
~~~

~~~text
$ cp internal/api/api.go /tmp/api.go
$ sed -i 's|p.Tenant, p.Subject, job)|p.Tenant, r.Header.Get("X-User"), job)|' internal/api/api.go
$ go test -count=1 -run 'TestCreatorIsRecorded' ./internal/api 2>&1 | grep -v '^FAIL' || true
--- FAIL: TestCreatorIsRecorded (0.01s)
    boundary_test.go:109: the job was created by "", and the token says acme-write
$ cp /tmp/api.go internal/api/api.go
~~~

The column is filled, every job has a creator, and the report looks good. But everybody can write any name in there. A record that the suspect fills in isn't evidence.

## Check it

<!-- run: . ./.lab.env && go run ./cmd/threats check && sed -i 's/"owner": "Ada", "until": "2027-12-31"}/"owner": "Ada", "until": "2026-06-30"}/' threats/model.json && { go run ./cmd/threats check | head -3 || true; } && sed -i 's/"until": "2026-06-30"}/"until": "2027-12-31"}/' threats/model.json -->

~~~bash
. ./.lab.env
go run ./cmd/threats check
sed -i 's/"owner": "Ada", "until": "2027-12-31"}/"owner": "Ada", "until": "2026-06-30"}/' threats/model.json
go run ./cmd/threats check | head -3 || true
sed -i 's/"until": "2026-06-30"}/"until": "2027-12-31"}/' threats/model.json
~~~

~~~text
$ . ./.lab.env
$ go run ./cmd/threats check
6 flows, 27 threats, 15 facts: the model and the code agree
$ sed -i 's/"owner": "Ada", "until": "2027-12-31"}/"owner": "Ada", "until": "2026-06-30"}/' threats/model.json
$ go run ./cmd/threats check | head -3 || true
still to do: 10
T3: accepted until 2026-06-30. Ada has to decide again
T6: accepted until 2026-06-30. Ada has to decide again
T11: accepted until 2026-06-30. Ada has to decide again
exit status 1
$ sed -i 's/"until": "2026-06-30"}/"until": "2027-12-31"}/' threats/model.json
~~~

When the date is over, the check fails, and somebody has to look again. It's annoying, and it's meant to be.

**Explain it:** Why is a guess at a public door a 3, and a stolen password file a 1? What has to be written next to an accepted risk? Why does the guard forget addresses when it's full? Why is blocking an account dangerous? Which of our decisions would you change, and what would you say to convince us?

**Read.** The chapter [*Design Tradeoffs*](https://google.github.io/building-secure-and-reliable-systems/raw/ch04.html) in *Building Secure and Reliable Systems* (Google, free online). Which of its tradeoffs did you meet in the guard?

Everything that we stop, we stop today. [Lesson 04](04-keep-it-true.md) is about next month.
