# 04 Keep it true

## The problem

Your threat model is right today. Next week, somebody adds a route. In a month, a test is renamed, and in three, a colleague turns one off "only until Friday". Most threat models die like that. They're written once, for an audit, as a document that nobody opens again.

Yours is a file next to the code. So it can be tested like code.

## The mental model

- **"We stop this" is a claim. A test is the proof.** No test, no claim.
- **A test that's skipped has proved nothing.** Neither has one that doesn't exist any more. Most tools count both as green. We don't.
- **Name the test for the threat, and the threat for the test.** When the test fails, whoever broke it reads the story, and knows what's at stake. That's better than "expected 429, got 200".
- **The check runs where nobody can forget it:** with every change, before it's merged.

## The pattern

Every "stop" has a test that fails when the protection is gone. One command checks the list, the code and the tests. Nothing gets merged when it says no.

## Build it

### Step 1. Run what the model names

<!-- file: internal/threats/tests.go -->
~~~go
package threats

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"maps"
	"os/exec"
	"slices"
	"strings"
)

// Unproved runs the tests that the model names, and lists those that don't pass.
// A test that's skipped, or that doesn't exist, proves nothing either.
func (m Model) Unproved(root string) ([]string, error) {
	wanted := map[string][]string{} // package -> tests
	users := map[string][]string{}  // package.test -> threats
	for _, threat := range m.Threats {
		for _, name := range threat.Tests {
			pkg, test, ok := strings.Cut(name, ".")
			if !ok || !strings.HasPrefix(test, "Test") {
				return nil, fmt.Errorf("%s: %q isn't a test. Write it like internal/api.TestName", threat.ID, name)
			}
			wanted[pkg] = append(wanted[pkg], test)
			users[name] = append(users[name], threat.ID)
		}
	}
	passed := map[string]string{}
	for _, pkg := range slices.Sorted(maps.Keys(wanted)) {
		command := exec.Command("go", "test", "-count=1", "-json", "-run", "^("+strings.Join(wanted[pkg], "|")+")$", "./"+pkg)
		command.Dir = root
		output, _ := command.Output() // a failure is in the lines, too
		lines := bufio.NewScanner(bytes.NewReader(output))
		lines.Buffer(nil, 1<<20)
		for lines.Scan() {
			var event struct{ Action, Test string }
			if json.Unmarshal(lines.Bytes(), &event) == nil && slices.Contains([]string{"pass", "fail", "skip"}, event.Action) {
				passed[pkg+"."+event.Test] = event.Action
			}
		}
	}
	var found []string
	for _, name := range slices.Sorted(maps.Keys(users)) {
		result := passed[name]
		switch result {
		case "pass":
			continue
		case "":
			result = "doesn't exist, or doesn't compile"
		case "fail":
			result = "fails"
		case "skip":
			result = "was skipped"
		}
		found = append(found, fmt.Sprintf("%s: %s %s", strings.Join(users[name], ", "), name, result))
	}
	return found, nil
}
~~~

<!-- edit: cmd/threats/main.go -->
~~~go
		found := append(model.Drift(facts), model.Gaps(time.Now())...)
~~~
~~~go
		found := append(model.Drift(facts), model.Gaps(time.Now())...)
		unproved, err := model.Unproved(".")
		if err != nil {
			log.Fatal(err)
		}
		found = append(found, unproved...)
~~~

`-run` with exact names runs only these tests, and `-json` says for each one whether it passed, failed or was skipped. A test that doesn't appear at all is the fourth case, and the most dangerous one.

<!-- file: internal/threats/threats_test.go -->
~~~go
package threats

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// write makes a small program in a directory of its own.
func write(t *testing.T, files map[string]string) string {
	t.Helper()
	root := t.TempDir()
	for name, text := range files {
		path := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

func TestDiscoverFindsTheWaysIn(t *testing.T) {
	root := write(t, map[string]string{
		"main.go": `package main
import ("net/http"; "os")
func main() {
	mux := http.NewServeMux()
	mux.HandleFunc("DELETE /jobs/{id}", nil)
	mux.Handle("/jobs/", nil)
	path := os.Getenv("PATH_TO_IT")
	mux.HandleFunc(path, nil)
	http.Get("http://example.test")
}`,
		"main_test.go": `package main
import "os"
var _ = os.Getenv("ONLY_IN_A_TEST")`,
		"db/x.sql": "grant select, Update on jobs\n to api;",
	})
	facts, err := Discover(root)
	if err != nil {
		t.Fatal(err)
	}
	want := "dials http|env PATH_TO_IT|grant SELECT on jobs to api|grant UPDATE on jobs to api|route ?|route DELETE /jobs/{id}"
	if got := strings.Join(facts.Sorted(), "|"); got != want {
		t.Errorf("found %s\nwant  %s", got, want)
	}
}

func TestDriftGoesBothWays(t *testing.T) {
	model := Model{Flows: []Flow{{ID: "F1", Facts: []string{"route GET /old"}}}}
	found := strings.Join(model.Drift(Facts{"route GET /new": "api.go:7"}), "\n")
	if !strings.Contains(found, "F1: the code doesn't do this any more: route GET /old") || !strings.Contains(found, "api.go:7: nobody has thought about this yet: route GET /new") {
		t.Errorf("drift: %s", found)
	}
}

func TestAcceptedRisksEnd(t *testing.T) {
	model := Model{
		Elements: []Element{{"a", "process", "one"}, {"b", "store", "one"}},
		Flows:    []Flow{{ID: "F1", From: "a", To: "b"}},
		Threats:  []Threat{{ID: "T1", Flow: "F1", Letter: "S", Likelihood: 1, Impact: 1, Decision: "accept", Because: "rare", Owner: "Ada", Until: "2027-06-30"}},
	}
	for day, want := range map[string]int{"2027-06-30": 0, "2027-07-02": 1} {
		today, _ := time.Parse(time.DateOnly, day)
		if found := model.Gaps(today); len(found) != want {
			t.Errorf("on %s: %v", day, found)
		}
	}
}
~~~

<!-- file: ops/check.sh -->
~~~bash
#!/usr/bin/env bash
# Starts a fresh lab, checks the threat model against the code and the tests, and removes the lab again.
set -euo pipefail
cd "$(dirname "$0")/.."
trap 'ops/lab.sh stop' EXIT
ops/lab.sh start > /dev/null
. ./.lab.env
go test -count=1 ./internal/threats
go run ./cmd/threats check
~~~

<!-- run: chmod +x ops/check.sh && ops/check.sh -->

~~~bash
chmod +x ops/check.sh
ops/check.sh
~~~

~~~text
$ chmod +x ops/check.sh
$ ops/check.sh
ok  	switchyard/tenantlab/internal/threats	0.013s
6 flows, 27 threats, 15 facts: the model and the code agree
~~~

One command. Put it into your CI as it is. It brings its own database, and leaves nothing behind.

### Step 2. A test that isn't one

`TestLive` needs a database. Without one, it skips itself. See what Go says about that, and what we say:

<!-- run: ops/lab.sh start > /dev/null && . ./.lab.env && unset TENANT_TEST_LIVE && go test -count=1 ./internal/api && { go run ./cmd/threats check || true; } -->

~~~bash
ops/lab.sh start > /dev/null && . ./.lab.env
unset TENANT_TEST_LIVE
go test -count=1 ./internal/api
go run ./cmd/threats check || true
~~~

~~~text
$ ops/lab.sh start > /dev/null && . ./.lab.env
$ unset TENANT_TEST_LIVE
$ go test -count=1 ./internal/api
ok  	switchyard/tenantlab/internal/api	0.072s
$ go run ./cmd/threats check || true
T9, T10, T15, T17, T20: internal/api.TestLive was skipped
still to do: 1
exit status 1
~~~

"ok", says Go. But five of the promises in our model rest on this one test. In many companies, the tests that matter for security have been skipped for years, because the machine that runs them has no database.

## Break it

Four small changes, as they happen in every project. Which ones does the check notice?

<!-- run: . ./.lab.env && try() { go run ./cmd/threats check 2>&1 | grep -v '^exit' | cut -c1-150 || true; } && mkdir -p /tmp/keep && cp db/schema.sql internal/api/api.go internal/api/guard.go internal/api/boundary_test.go /tmp/keep/ && echo "1. a new right for the API:" && echo "GRANT DELETE ON tenant_lab.jobs TO tenant_api;" >> db/schema.sql; try; cp /tmp/keep/schema.sql db/ && echo "2. a test gets a nicer name:" && sed -i 's/func TestReaderCantCreate/func TestRoles/' internal/api/boundary_test.go; try; cp /tmp/keep/boundary_test.go internal/api/ && echo "3. the guard is a bit more patient:" && sed -i 's/entry.count >= g.Limit {/entry.count >= g.Limit*1000 {/' internal/api/guard.go; try; cp /tmp/keep/guard.go internal/api/ && echo "4. a reader may do more:" && sed -i 's/return operation == readJob$/return true/' internal/api/api.go; try; cp /tmp/keep/api.go internal/api/ && echo "and without the changes:"; try -->

~~~bash
. ./.lab.env
try() { go run ./cmd/threats check 2>&1 | grep -v '^exit' | cut -c1-150 || true; }
mkdir -p /tmp/keep && cp db/schema.sql internal/api/api.go internal/api/guard.go internal/api/boundary_test.go /tmp/keep/
echo "1. a new right for the API:"
echo "GRANT DELETE ON tenant_lab.jobs TO tenant_api;" >> db/schema.sql; try; cp /tmp/keep/schema.sql db/
echo "2. a test gets a nicer name:"
sed -i 's/func TestReaderCantCreate/func TestRoles/' internal/api/boundary_test.go; try; cp /tmp/keep/boundary_test.go internal/api/
echo "3. the guard is a bit more patient:"
sed -i 's/entry.count >= g.Limit {/entry.count >= g.Limit*1000 {/' internal/api/guard.go; try; cp /tmp/keep/guard.go internal/api/
echo "4. a reader may do more:"
sed -i 's/return operation == readJob$/return true/' internal/api/api.go; try; cp /tmp/keep/api.go internal/api/
echo "and without the changes:"; try
~~~

~~~text
$ . ./.lab.env
$ try() { go run ./cmd/threats check 2>&1 | grep -v '^exit' | cut -c1-150 || true; }
$ mkdir -p /tmp/keep && cp db/schema.sql internal/api/api.go internal/api/guard.go internal/api/boundary_test.go /tmp/keep/
$ echo "1. a new right for the API:"
1. a new right for the API:
$ echo "GRANT DELETE ON tenant_lab.jobs TO tenant_api;" >> db/schema.sql; try; cp /tmp/keep/schema.sql db/
db/schema.sql: nobody has thought about this yet: grant DELETE on tenant_lab.jobs to tenant_api
still to do: 1
$ echo "2. a test gets a nicer name:"
2. a test gets a nicer name:
$ sed -i 's/func TestReaderCantCreate/func TestRoles/' internal/api/boundary_test.go; try; cp /tmp/keep/boundary_test.go internal/api/
T12: internal/api.TestReaderCantCreate doesn't exist, or doesn't compile
still to do: 1
$ echo "3. the guard is a bit more patient:"
3. the guard is a bit more patient:
$ sed -i 's/entry.count >= g.Limit {/entry.count >= g.Limit*1000 {/' internal/api/guard.go; try; cp /tmp/keep/guard.go internal/api/
T1, T4: internal/api.TestRefusalsAreLimited fails
still to do: 1
$ echo "4. a reader may do more:"
4. a reader may do more:
$ sed -i 's/return operation == readJob$/return true/' internal/api/api.go; try; cp /tmp/keep/api.go internal/api/
T9, T10, T15, T17, T20: internal/api.TestLive fails
T12: internal/api.TestReaderCantCreate fails
still to do: 2
$ echo "and without the changes:"; try
and without the changes:
6 flows, 27 threats, 15 facts: the model and the code agree
~~~

All four. The first is found because the code has a fact that the model doesn't know. The second, because a name is missing. The third and the fourth, because a test fails, and the line tells you which story has come true again.

## Check it

What can't this check see? Be as strict with your own tool as with everything else:

- A threat that nobody has thought of. It only knows your stories.
- A test that passes although the protection is gone. That's why each test here has to fail once, on purpose. You did it with two of them. Do it with the others.
- Whether a decision was wise.

So the file isn't finished when the check is green. Read it with a colleague every few months, and whenever something large changes: a new kind of customer, a new place where it runs, a new thing that it can do.

**Explain it:** Why does a skipped test count as a failure here? What's the difference between a fact that's missing and a test that fails? Who should be asked before an accepted risk gets a new date? What would you say to somebody who wants to delete a threat from the list, because "we've fixed that"?

**Read.** Izar Tarandach and others, the [*Threat Modeling Manifesto*](https://www.threatmodelingmanifesto.org/). It's one page. Which of its values does a file in the repository help with, and which one can no file replace?

<!-- run: ops/lab.sh stop && { docker ps -a --format '{{.Names}}' | grep -c '^security-' || true; } -->

~~~bash
ops/lab.sh stop
docker ps -a --format '{{.Names}}' | grep -c '^security-' || true
~~~

~~~text
$ ops/lab.sh stop
$ docker ps -a --format '{{.Names}}' | grep -c '^security-' || true
0
~~~

You have a list of what can go wrong, and a machine that keeps it true. The [gate](../gate/README.md) lets you do it for something that hasn't been built yet. After that, [the next part](../../README.md) goes after the holes that nobody has put on any list.
