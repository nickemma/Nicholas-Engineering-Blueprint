# 01 Draw what you have

## The problem

You can't protect a door that you don't know about. Most break-ins don't go through the front door that everybody watches. They go through a test page that somebody forgot, an old setting, or a database that can be reached from more places than anybody thought.

So before you ask what can go wrong, write down what there is. And do it in a way that can be compared with the code, because a drawing from last year shows last year's system.

## The mental model

- **Follow the data, not the code.** You don't draw functions or files. You draw where data comes from, where it goes, and where it lies. That's a **data-flow diagram**, and it needs four kinds of things: people and programs, processes, stores, and the flows between them.
- **A zone is where everybody trusts the same things.** Your server, your database and a stranger's program are in three different zones.
- **Where a flow goes from one zone into another, there's a border.** You know it as a **trust boundary** from [Shipping safely](../../../../2-core/08-shipping-safely/lessons/02-model-the-trust-boundary.md). Attacks happen at borders. Inside a zone, there's nobody to attack anybody.
- **Facts come from the code.** Each route is a way in. Each connection is a way out. Each environment variable changes what the program does. Each `GRANT` is a right that somebody has. You don't have to remember these. A program can find them.

## The pattern

Let a program list the facts. Let a person say what they mean. Then compare the two, and never stop comparing.

## Build it

### Step 1. Ask the code

Go's own parser can read your source. This looks for the calls that let something in or out:

<!-- file: internal/threats/facts.go -->
~~~go
// Package threats compares a written threat model with the code it's about.
package threats

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// Facts maps what the code lets in or out to the place where it does.
// A fact is a short text, like "route POST /jobs" or "dials redis".
type Facts map[string]string

// dials are the calls that open a connection to somewhere else.
var dials = map[string]string{
	"pgxpool.New": "postgres", "redis.NewClient": "redis",
	"net.Dial": "network", "net.DialTimeout": "network", "tls.Dial": "network",
	"http.Get": "http", "http.Post": "http", "http.PostForm": "http", "http.NewRequest": "http", "http.NewRequestWithContext": "http",
	"exec.Command": "command", "exec.CommandContext": "command",
}

var grant = regexp.MustCompile(`(?is)\bGRANT\s+(.+?)\s+ON\s+(.+?)\s+TO\s+(\w+)\s*;`)

// Discover reads all Go and SQL files below root, except tests.
func Discover(root string) (Facts, error) {
	facts := Facts{}
	files := token.NewFileSet()
	err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		name := entry.Name()
		if entry.IsDir() {
			if path != root && (strings.HasPrefix(name, ".") || name == "threats" || name == "testdata") {
				return filepath.SkipDir
			}
			return nil
		}
		place, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		switch {
		case strings.HasSuffix(name, ".sql"):
			raw, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			for _, m := range grant.FindAllStringSubmatch(string(raw), -1) {
				for _, right := range strings.Split(m[1], ",") {
					facts["grant "+strings.ToUpper(strings.TrimSpace(right))+" on "+strings.Join(strings.Fields(m[2]), " ")+" to "+m[3]] = place
				}
			}
		case strings.HasSuffix(name, ".go") && !strings.HasSuffix(name, "_test.go"):
			file, err := parser.ParseFile(files, path, nil, 0)
			if err != nil {
				return err
			}
			ast.Inspect(file, func(node ast.Node) bool {
				if call, ok := node.(*ast.CallExpr); ok {
					if fact := read(call); fact != "" {
						facts[fact] = place + ":" + strconv.Itoa(files.Position(call.Pos()).Line)
					}
				}
				return true
			})
		}
		return nil
	})
	return facts, err
}

// read says what one call lets in or out, or nothing.
func read(call *ast.CallExpr) string {
	selector, ok := call.Fun.(*ast.SelectorExpr)
	if !ok {
		return ""
	}
	name := selector.Sel.Name
	if pkg, ok := selector.X.(*ast.Ident); ok {
		full := pkg.Name + "." + name
		switch {
		case full == "os.Getenv" || full == "os.LookupEnv":
			return "env " + text(call, 0)
		case full == "net.Listen":
			return "listens " + text(call, 0)
		case dials[full] != "":
			return "dials " + dials[full]
		}
	}
	// A prefix without a method only sends requests on to another mux.
	if name == "Handle" || name == "HandleFunc" {
		if pattern := text(call, 0); strings.Contains(pattern, " ") || pattern == "?" {
			return "route " + pattern
		}
	}
	return ""
}

// text is an argument that's written in the code. "?" means that it's calculated, and somebody has to look.
func text(call *ast.CallExpr, i int) string {
	if i < len(call.Args) {
		if literal, ok := call.Args[i].(*ast.BasicLit); ok && literal.Kind == token.STRING {
			if value, err := strconv.Unquote(literal.Value); err == nil {
				return value
			}
		}
	}
	return "?"
}

// Sorted lists the facts in a fixed order.
func (f Facts) Sorted() []string {
	names := make([]string, 0, len(f))
	for name := range f {
		names = append(names, name)
	}
	slices.Sort(names)
	return names
}
~~~

It's short, and it's honest about its limits. If a route isn't written in the code but calculated, it says `route ?`, and somebody has to look. That's better than saying nothing.

### Step 2. Say what it means

<!-- file: internal/threats/model.go -->
~~~go
package threats

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"slices"
	"strings"
)

// Element is something that data comes from, goes to, or lies in.
type Element struct {
	Name string `json:"name"`
	Kind string `json:"kind"` // person, process or store
	Zone string `json:"zone"` // everything in one zone trusts the same things
}

// Flow is data on its way from one element to another.
type Flow struct {
	ID      string            `json:"id"`
	From    string            `json:"from"`
	To      string            `json:"to"`
	Carries string            `json:"carries"`
	Facts   []string          `json:"facts,omitempty"`   // where the code does this
}

type Model struct {
	Elements []Element `json:"elements"`
	Flows    []Flow    `json:"flows"`
}

func Load(path string) (Model, error) {
	file, err := os.Open(path)
	if err != nil {
		return Model{}, err
	}
	defer file.Close()
	var model Model
	decoder := json.NewDecoder(file)
	decoder.DisallowUnknownFields() // a misspelled field would be a rule that nobody checks
	if err := decoder.Decode(&model); err != nil {
		return Model{}, fmt.Errorf("%s: %w", path, err)
	}
	if _, err := decoder.Token(); err != io.EOF {
		return Model{}, fmt.Errorf("%s: something follows the model", path)
	}
	return model, nil
}

func (m Model) zone(name string) string {
	for _, element := range m.Elements {
		if element.Name == name {
			return element.Zone
		}
	}
	return ""
}

// Crosses says whether a flow goes from one zone into another.
func (m Model) Crosses(flow Flow) bool { return m.zone(flow.From) != m.zone(flow.To) }

// Drift lists what the code does and the model doesn't know, and the other way round.
func (m Model) Drift(facts Facts) []string {
	var found []string
	known := map[string]string{}
	for _, flow := range m.Flows {
		for _, fact := range flow.Facts {
			known[fact] = flow.ID
			if _, there := facts[fact]; !there {
				found = append(found, fmt.Sprintf("%s: the code doesn't do this any more: %s", flow.ID, fact))
			}
		}
	}
	for _, fact := range facts.Sorted() {
		if known[fact] == "" {
			found = append(found, fmt.Sprintf("%s: nobody has thought about this yet: %s", facts[fact], fact))
		}
	}
	return found
}

// Diagram draws the model for a page that understands Mermaid.
func (m Model) Diagram() string {
	var out strings.Builder
	out.WriteString("flowchart LR\n")
	var zones []string
	for _, element := range m.Elements {
		if !slices.Contains(zones, element.Zone) {
			zones = append(zones, element.Zone)
		}
	}
	shapes := map[string][2]string{"person": {"([", "])"}, "store": {"[(", ")]"}, "process": {"[", "]"}}
	for i, zone := range zones {
		fmt.Fprintf(&out, "  subgraph z%d[%s]\n", i, zone)
		for _, element := range m.Elements {
			if element.Zone == zone {
				shape := shapes[element.Kind]
				fmt.Fprintf(&out, "    %s%s%s%s\n", node(element.Name), shape[0], element.Name, shape[1])
			}
		}
		out.WriteString("  end\n")
	}
	for _, flow := range m.Flows {
		arrow := "-->"
		if m.Crosses(flow) {
			arrow = "-.->" // dashed: it crosses a border
		}
		fmt.Fprintf(&out, "  %s %s|%s: %s| %s\n", node(flow.From), arrow, flow.ID, flow.Carries, node(flow.To))
	}
	return out.String()
}

func node(name string) string { return strings.ReplaceAll(name, " ", "_") }
~~~

`DisallowUnknownFields` is there for a reason. If you write `"form"` and not `"from"`, a normal decoder says nothing, and you believe that something is checked that isn't.

<!-- file: cmd/threats/main.go -->
~~~go
// threats facts | check | diagram: the threat model in threats/model.json, and the code around it.
package main

import (
	"fmt"
	"log"
	"os"

	"switchyard/tenantlab/internal/threats"
)

func main() {
	log.SetFlags(0)
	if len(os.Args) != 2 {
		log.Fatal("usage: threats facts | check | diagram")
	}
	facts, err := threats.Discover(".")
	if err != nil {
		log.Fatal(err)
	}
	if os.Args[1] == "facts" {
		for _, fact := range facts.Sorted() {
			fmt.Printf("%-52s %s\n", fact, facts[fact])
		}
		return
	}
	model, err := threats.Load("threats/model.json")
	if err != nil {
		log.Fatal(err)
	}
	switch os.Args[1] {
	case "diagram":
		fmt.Print(model.Diagram())
	case "check":
		found := model.Drift(facts)
		for _, line := range found {
			fmt.Println(line)
		}
		if len(found) > 0 {
			log.Fatalf("still to do: %d", len(found))
		}
		fmt.Printf("%d flows, %d facts: the model and the code agree\n", len(model.Flows), len(facts))
	default:
		log.Fatal("usage: threats facts | check | diagram")
	}
}
~~~

<!-- run: go run ./cmd/threats facts -->

~~~bash
go run ./cmd/threats facts
~~~

~~~text
$ go run ./cmd/threats facts
dials postgres                                       cmd/tenant-lab/main.go:77
dials redis                                          internal/quota/redis.go:52
env TENANT_CREDENTIALS_FILE                          cmd/tenant-lab/main.go:52
env TENANT_DB_URL                                    cmd/tenant-lab/main.go:73
env TENANT_LAB_ADDR                                  cmd/tenant-lab/main.go:104
env TENANT_QUOTA_MODE                                cmd/tenant-lab/main.go:90
env TENANT_REDIS_URL                                 cmd/tenant-lab/main.go:94
grant INSERT on tenant_lab.jobs to tenant_api        db/schema.sql
grant SELECT on tenant_lab.jobs to tenant_api        db/schema.sql
grant USAGE on SCHEMA tenant_lab to tenant_api       db/schema.sql
listens tcp                                          cmd/tenant-lab/main.go:112
route GET /jobs/{id}                                 internal/api/api.go:55
route GET /jwks.json                                 internal/identity/http.go:19
route POST /jobs                                     internal/api/api.go:56
route POST /token                                    internal/identity/http.go:28
~~~

Fifteen facts. Did you expect all of them? Most people forget the settings. `TENANT_QUOTA_MODE` can switch off the budget that all your servers share, and it's only a word in a file.

### Step 3. Draw

Take a sheet of paper first. Draw the elements, put each into a zone, and draw the flows. Only then look at ours:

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
      "facts": ["route POST /token", "route GET /jwks.json"]},
    {"id": "F2", "from": "client program", "to": "jobs API", "carries": "token, job ID, job",
      "facts": ["route GET /jobs/{id}", "route POST /jobs", "listens tcp"]},
    {"id": "F3", "from": "jobs API", "to": "PostgreSQL", "carries": "tenant, job",
      "facts": ["dials postgres", "env TENANT_DB_URL", "grant INSERT on tenant_lab.jobs to tenant_api", "grant SELECT on tenant_lab.jobs to tenant_api", "grant USAGE on SCHEMA tenant_lab to tenant_api"]},
    {"id": "F4", "from": "jobs API", "to": "Redis", "carries": "tenant's budget",
      "facts": ["dials redis", "env TENANT_REDIS_URL", "env TENANT_QUOTA_MODE"]},
    {"id": "F5", "from": "operator", "to": "issuer", "carries": "client secrets, addresses, passwords",
      "facts": ["env TENANT_CREDENTIALS_FILE", "env TENANT_LAB_ADDR"]},
    {"id": "F6", "from": "jobs API", "to": "log", "carries": "errors"}
  ]
}
~~~

<!-- run: go run ./cmd/threats check && go run ./cmd/threats diagram -->

~~~bash
go run ./cmd/threats check
go run ./cmd/threats diagram
~~~

~~~text
$ go run ./cmd/threats check
6 flows, 15 facts: the model and the code agree
$ go run ./cmd/threats diagram
flowchart LR
  subgraph z0[outside]
    client_program[client program]
  end
  subgraph z1[server]
    issuer[issuer]
    jobs_API[jobs API]
  end
  subgraph z2[data]
    PostgreSQL[(PostgreSQL)]
    Redis[(Redis)]
  end
  subgraph z3[operations]
    operator([operator])
    log[(log)]
  end
  client_program -.->|F1: client ID and secret; back comes a token| issuer
  client_program -.->|F2: token, job ID, job| jobs_API
  jobs_API -.->|F3: tenant, job| PostgreSQL
  jobs_API -.->|F4: tenant's budget| Redis
  operator -.->|F5: client secrets, addresses, passwords| issuer
  jobs_API -.->|F6: errors| log
~~~

GitHub and many editors draw that text as a picture. A dashed arrow crosses a border. In our system, all six do.

Compare it with your own drawing. Did you have the log? Nobody attacks a log, you might think. But attackers write into it, and it may have things in it that they'd like to read. And did you have the operator? The person who starts the server is part of the system, too.

## Break it

A colleague adds a small thing. "Only for debugging, I'll take it out again":

<!-- run: cp internal/api/api.go /tmp/api.go && sed -i 's|^\treturn mux$|\tmux.HandleFunc("GET /debug/jobs", func(w http.ResponseWriter, r *http.Request) {})\n&|' internal/api/api.go && { go run ./cmd/threats check || true; } && cp /tmp/api.go internal/api/api.go && go run ./cmd/threats check -->

~~~bash
cp internal/api/api.go /tmp/api.go
sed -i 's|^\treturn mux$|\tmux.HandleFunc("GET /debug/jobs", func(w http.ResponseWriter, r *http.Request) {})\n&|' internal/api/api.go
go run ./cmd/threats check || true
cp /tmp/api.go internal/api/api.go
go run ./cmd/threats check
~~~

~~~text
$ cp internal/api/api.go /tmp/api.go
$ sed -i 's|^\treturn mux$|\tmux.HandleFunc("GET /debug/jobs", func(w http.ResponseWriter, r *http.Request) {})\n&|' internal/api/api.go
$ go run ./cmd/threats check || true
internal/api/api.go:57: nobody has thought about this yet: route GET /debug/jobs
still to do: 1
exit status 1
$ cp /tmp/api.go internal/api/api.go
$ go run ./cmd/threats check
6 flows, 15 facts: the model and the code agree
~~~

No test would have failed, because the page does what it should. And in a review of 40 files, one line is easy to miss. The tool doesn't know whether the page is dangerous. It only knows that nobody has thought about it, and that's enough.

## Check it

Which ways in does our program *not* find? Think of at least three before you read on. Here are some of ours: the ports that Docker opens, a library that opens a connection by itself, and what's inside `clients.json`. A list of facts that knows its own holes is useful. One that claims to be complete is dangerous.

**Explain it:** What's the difference between an element and a zone? Why does a flow inside a zone interest us less? Why does the model come from a person, and the facts from a program? What does `route ?` mean, and why is it better than silence?

**Read.** The first chapter of Adam Shostack's *Threat Modeling: Designing for Security*, or his short [four questions](https://github.com/adamshostack/4QuestionFrame). Which of the four have you answered now?

You know what you have. [Lesson 02](02-think-like-an-attacker.md) looks at it with somebody else's eyes.
