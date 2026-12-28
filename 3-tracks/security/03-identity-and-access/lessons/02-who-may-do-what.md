# 02 Who may do what

## The problem

Your broker has a line of Go that says who gets what. It has two entries. Next month it has forty, with exceptions: billing only during the day, a consultant until the end of January, Ada everything, but nobody may ever delete an invoice. If all that is `if` and `else`, then nobody can answer the simplest question of all: *what may the worker do?*

So the rules move out of the code and into a file that people can read, compare and review. And the code gets smaller: it answers one question, and it's the same for everybody.

## The mental model

- **A request has three words:** who, does what, to what. `worker login role/can_work`.
- **A statement has patterns for the same three words,** and an effect: allow or deny.
- **No is the answer when nobody has said anything.** You have to allow a thing to get it. You don't have to forbid the rest.
- **One deny beats every allow.** So the order of the statements doesn't matter, and an exception can't be lost because it's on the wrong line. AWS, Kubernetes admission and most cloud policies work like this.
- **A policy that isn't understood is no policy.** If somebody writes `"wehn"`, the program must stop, and not leave out the condition.

## The pattern

Start with no. Allow by name. Deny what must never happen. And always say which statement it was.

## Build it

### Step 1. Deciding

<!-- file: internal/policy/policy.go -->
~~~go
// Package policy answers one question: may this workload do this to that, now? And it says why.
package policy

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
)

type Statement struct {
	Name    string   `json:"name"`
	Effect  string   `json:"effect"` // allow or deny
	Who     []string `json:"who"`
	Actions []string `json:"actions"`
	On      []string `json:"on"`
	When    *When    `json:"when,omitempty"`
}

// When narrows a statement. All that's set has to be true.
type When struct {
	From   string    `json:"from,omitempty"`   // a time of the day, UTC: "08:00"
	To     string    `json:"to,omitempty"`     // until this time, which isn't in it
	Before time.Time `json:"before,omitzero"`  // the statement ends here
	Ticket bool      `json:"ticket,omitempty"` // the request has to name a ticket
}

type Request struct {
	Who, Action, On string
	Now             time.Time
	Ticket          string
}

type Policy struct {
	Statements []Statement `json:"statements"`
}

// Read refuses everything that it doesn't understand. A word that's spelled wrong mustn't be a rule that's missing.
func Read(data []byte) (Policy, error) {
	var p Policy
	d := json.NewDecoder(bytes.NewReader(data))
	d.DisallowUnknownFields()
	if err := d.Decode(&p); err != nil {
		return Policy{}, err
	}
	if d.More() {
		return Policy{}, errors.New("there's something after the policy")
	}
	names := map[string]bool{}
	for _, s := range p.Statements {
		if err := s.check(); err != nil {
			return Policy{}, fmt.Errorf("statement %q: %w", s.Name, err)
		}
		if names[s.Name] {
			return Policy{}, fmt.Errorf("two statements are called %q", s.Name)
		}
		names[s.Name] = true
	}
	return p, nil
}

func (s Statement) check() error {
	switch {
	case s.Name == "":
		return errors.New("it needs a name, because the log will say it")
	case s.Effect != "allow" && s.Effect != "deny":
		return fmt.Errorf("the effect is %q, not allow or deny", s.Effect)
	case len(s.Who) == 0 || len(s.Actions) == 0 || len(s.On) == 0:
		return errors.New("who, actions and on can't be empty")
	}
	if s.When != nil {
		if (s.When.From == "") != (s.When.To == "") {
			return errors.New("from and to belong together")
		}
		for _, at := range []string{s.When.From, s.When.To} {
			if _, err := time.Parse("15:04", at); at != "" && err != nil {
				return fmt.Errorf("%q isn't a time", at)
			}
		}
	}
	return nil
}

// Decide says yes only if a statement allows it and none denies it. The order of the statements never matters.
func (p Policy) Decide(r Request) (bool, string) {
	allowed := ""
	for _, s := range p.Statements {
		if !s.matches(r) {
			continue
		}
		if s.Effect == "deny" {
			return false, "denied by " + s.Name
		}
		if allowed == "" {
			allowed = s.Name
		}
	}
	if allowed == "" {
		return false, "nothing allows it"
	}
	return true, "allowed by " + allowed
}

func (s Statement) matches(r Request) bool {
	any := func(patterns []string, text string) bool {
		return slices.ContainsFunc(patterns, func(p string) bool { return Match(p, text) })
	}
	return any(s.Who, r.Who) && any(s.Actions, r.Action) && any(s.On, r.On) && s.When.holds(r)
}

func (w *When) holds(r Request) bool {
	if w == nil {
		return true
	}
	if w.From != "" {
		now := r.Now.UTC().Format("15:04")
		inside := w.From <= now && now < w.To
		if w.From > w.To { // over midnight
			inside = w.From <= now || now < w.To
		}
		if !inside {
			return false
		}
	}
	return (w.Before.IsZero() || r.Now.Before(w.Before)) && (!w.Ticket || r.Ticket != "")
}

// Match compares part by part: "table/*" is every table, but not "table/jobs/archive". "**" at the end is everything below.
func Match(pattern, text string) bool {
	ps, ts := strings.Split(pattern, "/"), strings.Split(text, "/")
	for i, p := range ps {
		if p == "**" && i == len(ps)-1 {
			return len(ts) > i
		}
		if i >= len(ts) || ts[i] == "" || p != "*" && p != ts[i] {
			return false
		}
	}
	return len(ps) == len(ts)
}
~~~

`Decide` is ten lines, and it's the part that everybody trusts. Look at `Match`, too: it compares part by part. `table/*` doesn't match `table/jobs/archive`, and `wor*` matches nothing at all. A pattern that means less than you think is a nuisance. One that means more is a hole.

### Step 2. Rules about rules

You can write a table with examples, and you should. But a policy has more combinations than you'll think of. So say what has to be true for *every* policy, and try 50,000 of them:

<!-- file: internal/policy/policy_test.go -->
~~~go
package policy

import (
	"fmt"
	"math/rand/v2"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestMatch(t *testing.T) {
	for _, c := range []struct {
		pattern, text string
		want          bool
	}{
		{"table/jobs", "table/jobs", true}, {"table/jobs", "table/jobs2", false}, {"table/jobs", "table", false},
		{"table/*", "table/jobs", true}, {"table/*", "table/jobs/archive", false}, {"table/*", "table/", false}, {"table/*", "table", false},
		{"table/**", "table/jobs/archive", true}, {"table/**", "table", false}, {"table/**", "tables/jobs", false},
		{"*", "worker", true}, {"*", "worker/2", false}, {"**", "worker/2", true}, {"*", "", false},
		{"**/jobs", "a/b/jobs", false}, {"wor*", "worker", false},
	} {
		if got := Match(c.pattern, c.text); got != c.want {
			t.Errorf("%q on %q: %v", c.pattern, c.text, got)
		}
	}
}

func TestReadRefusesWhatItDoesntUnderstand(t *testing.T) {
	good := `{"statements": [{"name": "a", "effect": "allow", "who": ["w"], "actions": ["read"], "on": ["x"], "when": {"from": "08:00", "to": "18:00"}}]}`
	if _, err := Read([]byte(good)); err != nil {
		t.Fatal(err)
	}
	for _, change := range [][2]string{{`"when"`, `"wehn"`}, {`"allow"`, `"Allow"`}, {`"allow"`, `"dney"`}, {`"name": "a"`, `"name": ""`}, {`["w"]`, `[]`},
		{`"to": "18:00"`, `"to": ""`}, {`08:00`, `8 o'clock`}, {`]}`, `]} {"statements": []}`}} {
		if _, err := Read([]byte(strings.Replace(good, change[0], change[1], 1))); err == nil {
			t.Errorf("%s instead of %s is accepted", change[1], change[0])
		}
	}
}

// Three rules that hold for every policy, whatever is in it.
func TestRulesOfRules(t *testing.T) {
	random := rand.New(rand.NewPCG(3, 3))
	pick := func(from ...string) string { return from[random.IntN(len(from))] }
	statement := func(i int) Statement {
		s := Statement{Name: fmt.Sprint(i), Effect: pick("allow", "allow", "deny"), Who: []string{pick("worker", "billing", "*")},
			Actions: []string{pick("read", "write", "*")}, On: []string{pick("table/jobs", "table/invoices", "table/*", "**")}}
		if random.IntN(3) == 0 {
			s.When = &When{From: pick("08:00", "22:00"), To: pick("06:00", "18:00"), Ticket: random.IntN(2) == 0}
		}
		return s
	}
	allowed := 0
	for range 50_000 {
		var p Policy
		for i := range random.IntN(6) {
			p.Statements = append(p.Statements, statement(i))
		}
		r := Request{Who: pick("worker", "billing"), Action: pick("read", "write"), On: pick("table/jobs", "table/invoices"), Ticket: pick("", "T-1"),
			Now: time.Date(2026, 12, 28, random.IntN(24), 0, 0, 0, time.UTC)}
		before, why := p.Decide(r)
		if before {
			allowed++
		}
		mixed := Policy{slices.Clone(p.Statements)}
		random.Shuffle(len(mixed.Statements), func(i, j int) {
			mixed.Statements[i], mixed.Statements[j] = mixed.Statements[j], mixed.Statements[i]
		})
		if after, _ := mixed.Decide(r); after != before {
			t.Fatalf("the order matters: %+v %+v", p, r)
		}
		more := statement(99)
		more.Effect = "deny"
		if after, _ := (Policy{append(slices.Clone(p.Statements), more)}).Decide(r); after && !before {
			t.Fatalf("one more deny allows something: %+v %+v", p, r)
		}
		if before && !slices.ContainsFunc(p.Statements, func(s Statement) bool { return s.Effect == "allow" && "allowed by "+s.Name == why }) {
			t.Fatalf("it says yes, and nobody has allowed it: %s", why)
		}
	}
	if allowed < 5_000 || allowed > 45_000 {
		t.Errorf("%d of 50,000 were allowed. That's no test of both answers", allowed)
	}
}
~~~

The three rules are the mental model again: the order never matters, one more deny never allows anything, and a yes always has a statement that said it. The last lines check the test itself. If nearly all the answers were "no", it would be a bad test, and nobody would notice.

<!-- run: go vet ./... && go test -count=1 ./internal/policy -->

~~~bash
go vet ./... && go test -count=1 ./internal/policy
~~~

~~~text
$ go vet ./... && go test -count=1 ./internal/policy
ok  	keys/internal/policy	0.176s
~~~

### Step 3. A policy

<!-- file: policy.json -->
~~~json
{"statements": [
  {"name": "worker-works", "effect": "allow", "who": ["worker"], "actions": ["login"], "on": ["role/can_work"]},
  {"name": "billing-bills", "effect": "allow", "who": ["billing"], "actions": ["login"], "on": ["role/can_bill"],
   "when": {"from": "06:00", "to": "20:00"}},
  {"name": "people-look-at-jobs", "effect": "allow", "who": ["person/*"], "actions": ["read"], "on": ["table/jobs"]},
  {"name": "people-look-at-everything-with-a-ticket", "effect": "allow", "who": ["person/*"], "actions": ["read"], "on": ["table/*"],
   "when": {"ticket": true, "before": "2027-02-01T00:00:00Z"}},
  {"name": "nobody-deletes-invoices", "effect": "deny", "who": ["**"], "actions": ["delete"], "on": ["table/invoices"]},
  {"name": "admins-do-everything", "effect": "allow", "who": ["person/ada"], "actions": ["*"], "on": ["**"]}
]}
~~~

And a way to ask it:

<!-- file: cmd/policy/main.go -->
~~~go
// policy WHO ACTION ON [--at=RFC3339] [--ticket=T]: what does policy.json say, and why? Exit code 0 is yes, and 1 is no.
// policy table: everything that the policy's own words can ask.
package main

import (
	"flag"
	"fmt"
	"log"
	"os"
	"slices"
	"strings"
	"time"

	"keys/internal/policy"
)

func main() {
	at := flag.String("at", time.Now().UTC().Format(time.RFC3339), "when")
	ticket := flag.String("ticket", "", "a ticket")
	flag.Parse()
	data, err := os.ReadFile("policy.json")
	if err != nil {
		log.Fatal(err)
	}
	p, err := policy.Read(data)
	if err != nil {
		log.Fatal("policy.json: ", err)
	}
	now, err := time.Parse(time.RFC3339, *at)
	if err != nil {
		log.Fatal(err)
	}
	switch flag.NArg() {
	case 3:
		yes, why := p.Decide(policy.Request{Who: flag.Arg(0), Action: flag.Arg(1), On: flag.Arg(2), Now: now, Ticket: *ticket})
		fmt.Println(map[bool]string{true: "yes", false: "no"}[yes]+":", why)
		if !yes {
			os.Exit(1)
		}
	case 1:
		table(p, now, *ticket)
	default:
		log.Fatal("policy WHO ACTION ON, or policy table")
	}
}

// table asks about each name in the policy. A "*" in it becomes "any", somebody whom the policy doesn't know.
func table(p policy.Policy, now time.Time, ticket string) {
	var whos, actions, ons []string
	for _, s := range p.Statements {
		whos, actions, ons = append(whos, s.Who...), append(actions, s.Actions...), append(ons, s.On...)
	}
	names := func(all []string) []string {
		for i := range all {
			all[i] = strings.NewReplacer("**", "any", "*", "any").Replace(all[i])
		}
		slices.Sort(all)
		return slices.Compact(all)
	}
	for _, who := range names(whos) {
		for _, on := range names(ons) {
			var may []string
			for _, action := range names(actions) {
				if yes, _ := p.Decide(policy.Request{Who: who, Action: action, On: on, Now: now, Ticket: ticket}); yes {
					may = append(may, action)
				}
			}
			if len(may) > 0 {
				fmt.Printf("%-12s %-16s %s\n", who, on, strings.Join(may, ", "))
			}
		}
	}
}
~~~

<!-- run: go build -o bin/ ./cmd/policy && bin/policy --at=2026-12-28T10:00:00Z worker login role/can_work && { bin/policy --at=2026-12-28T10:00:00Z worker login role/can_bill || true; } && { bin/policy --at=2026-12-28T23:00:00Z billing login role/can_bill || true; } && { bin/policy --at=2026-12-28T10:00:00Z person/ada delete table/invoices || true; } -->

~~~bash
go build -o bin/ ./cmd/policy
bin/policy --at=2026-12-28T10:00:00Z worker login role/can_work
bin/policy --at=2026-12-28T10:00:00Z worker login role/can_bill || true
bin/policy --at=2026-12-28T23:00:00Z billing login role/can_bill || true
bin/policy --at=2026-12-28T10:00:00Z person/ada delete table/invoices || true
~~~

~~~text
$ go build -o bin/ ./cmd/policy
$ bin/policy --at=2026-12-28T10:00:00Z worker login role/can_work
yes: allowed by worker-works
$ bin/policy --at=2026-12-28T10:00:00Z worker login role/can_bill || true
no: nothing allows it
$ bin/policy --at=2026-12-28T23:00:00Z billing login role/can_bill || true
no: nothing allows it
$ bin/policy --at=2026-12-28T10:00:00Z person/ada delete table/invoices || true
no: denied by nobody-deletes-invoices
~~~

"No" comes in two kinds, and the difference helps you at three in the morning. "Nothing allows it" means that a statement is missing, or its condition isn't true. "Denied by" means that somebody wanted it like that.

### Step 4. The whole table

<!-- run: bin/policy --at=2026-12-28T10:00:00Z table -->

~~~bash
bin/policy --at=2026-12-28T10:00:00Z table
~~~

~~~text
$ bin/policy --at=2026-12-28T10:00:00Z table
billing      role/can_bill    login
person/ada   any              any, delete, login, read
person/ada   role/can_bill    any, delete, login, read
person/ada   role/can_work    any, delete, login, read
person/ada   table/any        any, delete, login, read
person/ada   table/invoices   any, login, read
person/ada   table/jobs       any, delete, login, read
person/any   table/jobs       read
worker       role/can_work    login
~~~

*This* is what a review should look at, and not the file. Six statements are easy to read, and still: did you see in the file that Ada can log in as every role? "Any" stands for somebody or something that the policy doesn't know by name. Be careful with each line that has it.

### Step 5. The broker asks

<!-- edit: cmd/broker/main.go -->
~~~go
	"keys/internal/token"
)

// What each workload gets. Lesson 02 turns this into a policy.
var roles = map[string]string{"worker": "can_work", "billing": "can_bill"}
~~~
~~~go
	"keys/internal/policy"
	"keys/internal/token"
)
~~~

<!-- edit: cmd/broker/main.go -->
~~~go
	life  time.Duration
~~~
~~~go
	life  time.Duration
	rules policy.Policy
~~~

<!-- edit: cmd/broker/main.go -->
~~~go
	role, ok := roles[who.Subject]
	if !ok {
		log.Printf("refused %s: there's nothing for it", who.Subject)
~~~
~~~go
	role := r.FormValue("role")
	ok, why := b.rules.Decide(policy.Request{Who: who.Subject, Action: "login", On: "role/" + role, Now: now})
	if !ok {
		log.Printf("refused %s as %q: %s", who.Subject, role, why)
~~~

<!-- edit: cmd/broker/main.go -->
~~~go
	log.Printf("%s is %s until %s", l.User, who.Subject, l.Until.Format(time.TimeOnly)) // never the password
~~~
~~~go
	log.Printf("%s is %s until %s, %s", l.User, who.Subject, l.Until.Format(time.TimeOnly), why) // never the password
~~~

<!-- edit: cmd/broker/main.go -->
~~~go
	}
	pool, err := pgxpool.New(context.Background(), os.Getenv("BROKER_DB_URL"))
~~~
~~~go
	}
	data, err := os.ReadFile("policy.json")
	if err != nil {
		log.Fatal(err)
	}
	rules, err := policy.Read(data)
	if err != nil {
		log.Fatal("policy.json: ", err) // no broker is better than one with half a policy
	}
	pool, err := pgxpool.New(context.Background(), os.Getenv("BROKER_DB_URL"))
~~~

<!-- edit: cmd/broker/main.go -->
~~~go
	b := &broker{agent: public, maker: logins.Maker{DB: pool}, life: *life, used: map[string]time.Time{}}
~~~
~~~go
	b := &broker{agent: public, maker: logins.Maker{DB: pool}, life: *life, rules: rules, used: map[string]time.Time{}}
~~~

<!-- edit: cmd/worker/main.go -->
~~~go
	"net/http"
~~~
~~~go
	"net/http"
	"net/url"
~~~

<!-- edit: cmd/worker/main.go -->
~~~go
func login(ctx context.Context) (*pgx.Conn, time.Time, error) {
~~~
~~~go
func login(ctx context.Context, role string) (*pgx.Conn, time.Time, error) {
~~~

<!-- edit: cmd/worker/main.go -->
~~~go
	r, err := http.NewRequestWithContext(ctx, "POST", "http://127.0.0.1:9200/login", nil)
~~~
~~~go
	r, err := http.NewRequestWithContext(ctx, "POST", "http://127.0.0.1:9200/login?role="+url.QueryEscape(role), nil)
~~~

<!-- edit: cmd/worker/main.go -->
~~~go
	rounds := flag.Int("rounds", 15, "how many seconds to work")
~~~
~~~go
	rounds := flag.Int("rounds", 15, "how many seconds to work")
	role := flag.String("role", "can_work", "what it wants to be allowed")
~~~

<!-- edit: cmd/worker/main.go -->
~~~go
			fresh, at, err := login(ctx)
~~~
~~~go
			fresh, at, err := login(ctx, *role)
~~~

<!-- run: go vet ./... && go test -count=1 ./cmd/broker && go build -o bin/ ./cmd/... && ops/entries.sh && ops/up.sh bin/worker --rounds 2 && ops/up.sh bin/worker --rounds 1 --role can_bill 2>&1 | cut -d' ' -f3- && grep refused run/broker.log | cut -d' ' -f3- -->

~~~bash
go vet ./... && go test -count=1 ./cmd/broker && go build -o bin/ ./cmd/...
ops/entries.sh
ops/up.sh bin/worker --rounds 2
ops/up.sh bin/worker --rounds 1 --role can_bill 2>&1 | cut -d' ' -f3-
grep refused run/broker.log | cut -d' ' -f3-
~~~

~~~text
$ go vet ./... && go test -count=1 ./cmd/broker && go build -o bin/ ./cmd/...
ok  	keys/cmd/broker	0.007s
$ ops/entries.sh
$ ops/up.sh bin/worker --rounds 2
 0  tmp_worker_icun5iwnzx sees 2 jobs
 1  tmp_worker_icun5iwnzx sees 2 jobs
$ ops/up.sh bin/worker --rounds 1 --role can_bill 2>&1 | cut -d' ' -f3-
no new login: the broker says 403 Forbidden
$ grep refused run/broker.log | cut -d' ' -f3-
refused worker as "can_bill": nothing allows it
~~~

The worker is told "forbidden", and no more. The reason is in *our* log. You know that from the desk: whoever is trying things out shouldn't get help.

## Break it

Somebody wants to be extra safe, and forbids the worker to touch invoices. They type quickly:

<!-- run: cp policy.json /tmp/policy.json && sed -i 's|"actions": \["delete"\], "on": \["table/invoices"\]|"actions": ["delete"], "on": ["tables/invoices"]|' policy.json && bin/policy person/ada delete table/invoices && cp /tmp/policy.json policy.json -->

~~~bash
cp policy.json /tmp/policy.json
sed -i 's|"actions": \["delete"\], "on": \["table/invoices"\]|"actions": ["delete"], "on": ["tables/invoices"]|' policy.json
bin/policy person/ada delete table/invoices
cp /tmp/policy.json policy.json
~~~

~~~text
$ cp policy.json /tmp/policy.json
$ sed -i 's|"actions": \["delete"\], "on": \["table/invoices"\]|"actions": ["delete"], "on": ["tables/invoices"]|' policy.json
$ bin/policy person/ada delete table/invoices
yes: allowed by admins-do-everything
$ cp /tmp/policy.json policy.json
~~~

`tables` instead of `table`. The file is still correct, all your tests pass, and Ada can delete invoices. A wrong *allow* is noticed on the same day, because somebody can't work. **A wrong deny is silent.** Nobody ever calls to say that they can do too much.

So write down what must never be allowed, as questions, and ask them each time the policy changes:

<!-- file: never.txt -->
~~~text
person/ada delete table/invoices
billing delete table/invoices
worker login role/can_bill
worker read table/invoices
billing login role/can_work
person/guest login role/can_work
person/guest delete table/jobs
~~~

<!-- file: ops/never.sh -->
~~~bash
#!/usr/bin/env bash
# never.sh: each line of never.txt is something that must not be allowed, at any time of the day, with a ticket or without.
cd "$(dirname "$0")/.." || exit 1
wrong=0 asked=0
while read -r who action on; do
    for hour in 03 10 21; do
        for ticket in "" T-1; do
            asked=$((asked + 1))
            if why=$(bin/policy --at="2026-12-28T$hour:00:00Z" --ticket="$ticket" "$who" "$action" "$on"); then
                echo "NEVER: $who $action $on at $hour:00 with ticket '$ticket': $why"
                wrong=1
            fi
        done
    done
done < never.txt
[[ $wrong = 0 ]] && echo "asked $asked times, never allowed"
exit $wrong
~~~

<!-- run: chmod +x ops/never.sh && ops/never.sh && sed -i 's|"on": \["table/invoices"\]}|"on": ["tables/invoices"]}|' policy.json && { ops/never.sh || echo "exit $?"; } && cp /tmp/policy.json policy.json -->

~~~bash
chmod +x ops/never.sh
ops/never.sh
sed -i 's|"on": \["table/invoices"\]}|"on": ["tables/invoices"]}|' policy.json
ops/never.sh || echo "exit $?"
cp /tmp/policy.json policy.json
~~~

~~~text
$ chmod +x ops/never.sh
$ ops/never.sh
asked 42 times, never allowed
$ sed -i 's|"on": \["table/invoices"\]}|"on": ["tables/invoices"]}|' policy.json
$ ops/never.sh || echo "exit $?"
NEVER: person/ada delete table/invoices at 03:00 with ticket '': yes: allowed by admins-do-everything
NEVER: person/ada delete table/invoices at 03:00 with ticket 'T-1': yes: allowed by admins-do-everything
NEVER: person/ada delete table/invoices at 10:00 with ticket '': yes: allowed by admins-do-everything
NEVER: person/ada delete table/invoices at 10:00 with ticket 'T-1': yes: allowed by admins-do-everything
NEVER: person/ada delete table/invoices at 21:00 with ticket '': yes: allowed by admins-do-everything
NEVER: person/ada delete table/invoices at 21:00 with ticket 'T-1': yes: allowed by admins-do-everything
exit 1
$ cp /tmp/policy.json policy.json
~~~

## Check it

1. Why does `Read` stop at a field that it doesn't know? Go's JSON package would just leave it out.
2. A request can say `ticket=T-1`. Who checks that this ticket exists?
3. A statement says `"before": "2027-02-01"`. On 1 February the consultant calls, because they can't work. Is that a mistake in the design?

<details><summary>Answers</summary>

1. If `"when"` is spelled wrong and left out, then the statement holds *always*. A narrow permission would turn into a wide one, without a sound.
2. Nobody, so far. The policy only sees that there's some text. It's as good as the program that fills in the request. In real life, the broker asks the ticket system. If it can't reach it, the answer is no.
3. No, that's what it's for. A permission with an end has to be asked for again, and then somebody thinks about it. The other way round, you'd find it in three years, in a review. But a warning a week before would be polite.

</details>

**Explain it:** Why does deny beat allow, and what would you have to look at if it didn't? Which mistake in a policy does nobody call you about? What does the table show that the file doesn't?

**Read.** Amazon's [*Policy evaluation logic*](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_evaluation-logic.html). Find your ten lines in it, and then the things that yours can't do.
