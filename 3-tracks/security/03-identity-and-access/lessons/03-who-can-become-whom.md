# 03 Who can become whom

## The problem

Lesson 02 ended with a table. Bob has two lines in it: he may look at jobs, and he may start the pipeline. Harmless. Then Bob starts the pipeline with his own branch. The pipeline puts his program in place and enters it as `billing`. Now a program that Bob wrote gets logins for the invoices.

No line of the policy says that Bob may read invoices. The table doesn't either. Each right was given for a good reason, by a careful person, and together they make a way in. Nearly every large break-in in a cloud has such a chain in the middle.

## The mental model

- **A right isn't only what it says. It's also what you can make of it.** "May write the entries" means "may be anybody who's entered".
- **Draw it as a graph.** Each identity is a point. There's an arrow from A to B if A can *act as* B.
- **The question is then an old one: is there a way from here to there?** You know breadth-first search from the [DSA track](../../../../dsa/README.md). It even finds the shortest way.
- **The policy doesn't know the arrows.** That writing `entries` turns you into somebody else is knowledge about your *system*. Somebody has to write it down.
- **The tool can prove that there *is* a way.** It can't prove that there's none. It only knows the arrows that you've told it.

## The pattern

List who exists. List each right that turns you into somebody else. Search. Then cut the arrow that's needed least, and write down the pairs that must never be joined again.

## Build it

### Step 1. The search

<!-- file: internal/reach/reach.go -->
~~~go
// Package reach answers: who can become whom, and how? A right isn't only what it says. It's also what you can make of it.
package reach

import (
	"fmt"
	"slices"
	"time"

	"keys/internal/policy"
)

type Step struct{ To, Why string }

// Graph has a step from A to B if A can act as B.
type Graph map[string][]Step

func (g Graph) Add(from, to, why string) {
	if from != to && !slices.ContainsFunc(g[from], func(s Step) bool { return s.To == to }) {
		g[from] = append(g[from], Step{to, why})
	}
}

// Way finds a shortest way from one to the other, or nothing.
func (g Graph) Way(from, to string) []Step {
	type visit struct {
		at  string
		way []Step
	}
	seen := map[string]bool{from: true}
	for queue := []visit{{from, nil}}; len(queue) > 0; queue = queue[1:] {
		v := queue[0]
		if v.at == to {
			return v.way
		}
		for _, s := range g[v.at] {
			if !seen[s.To] {
				seen[s.To] = true
				queue = append(queue, visit{s.To, append(slices.Clip(v.way), s)})
			}
		}
	}
	return nil
}

// World says what the policy can't: who exists, and which rights turn you into somebody else.
type World struct {
	Who     []string `json:"who"`
	Becomes []struct {
		Action string   `json:"action"`
		On     string   `json:"on"`
		To     []string `json:"to"`
	} `json:"becomes"`
}

// FromPolicy looks at the worst case: a condition that's true at some hour, or with some ticket, counts as true.
func FromPolicy(p policy.Policy, w World, day time.Time) Graph {
	g := Graph{}
	for _, who := range w.Who {
		for _, b := range w.Becomes {
			if why, ok := ever(p, who, b.Action, b.On, day); ok {
				for _, to := range b.To {
					g.Add(who, to, fmt.Sprintf("%s %s, %s", b.Action, b.On, why))
				}
			}
		}
	}
	return g
}

func ever(p policy.Policy, who, action, on string, day time.Time) (string, bool) {
	for hour := range 24 {
		for _, ticket := range []string{"", "any"} {
			r := policy.Request{Who: who, Action: action, On: on, Now: day.Truncate(24 * time.Hour).Add(time.Duration(hour) * time.Hour), Ticket: ticket}
			if yes, why := p.Decide(r); yes {
				return why, true
			}
		}
	}
	return "", false
}
~~~

`ever` takes the worst case. A right that's only there between two and three at night still counts, because an attacker can wait.

### Step 2. The arrows of your system

First, the two statements that Bob's story needs:

<!-- edit: policy.json -->
~~~json
   "when": {"ticket": true, "before": "2027-02-01T00:00:00Z"}},
~~~
~~~json
   "when": {"ticket": true, "before": "2027-02-01T00:00:00Z"}},
  {"name": "bob-starts-the-pipeline", "effect": "allow", "who": ["person/bob"], "actions": ["run"], "on": ["pipeline"]},
  {"name": "deployer-puts-new-programs-in-place", "effect": "allow", "who": ["deployer"], "actions": ["write"], "on": ["program/*", "entries"]},
~~~

And here's what the policy can't know:

<!-- file: world.json -->
~~~json
{"who": ["worker", "billing", "deployer", "person/ada", "person/bob", "person/guest"],
 "becomes": [
  {"action": "login", "on": "role/can_work", "to": ["role/can_work"]},
  {"action": "login", "on": "role/can_bill", "to": ["role/can_bill"]},
  {"action": "run", "on": "pipeline", "to": ["deployer"]},
  {"action": "write", "on": "entries", "to": ["worker", "billing", "deployer"]},
  {"action": "write", "on": "policy", "to": ["worker", "billing", "deployer", "person/ada"]}
 ]}
~~~

Did you expect an arrow for "write `program/billing`"? There's none, and that's your own work from lesson 01. The agent compares the program with the hash in the entries. Whoever only swaps the program has a program without an identity. The arrow is at the *entries*.

<!-- file: cmd/reach/main.go -->
~~~go
// reach TARGET: who can become TARGET, and how?
// reach --never=FILE: each line names two that must have no way from the first to the second.
// With --kubernetes=FILE, it asks about a cluster, and not about policy.json.
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"os"
	"slices"
	"strings"
	"time"

	"keys/internal/policy"
	"keys/internal/reach"
)

func read(name string) []byte {
	data, err := os.ReadFile(name)
	if err != nil {
		log.Fatal(err)
	}
	return data
}

func show(who string, way []reach.Step) {
	fmt.Printf("%s, in %d\n", who, len(way))
	for _, s := range way {
		fmt.Printf("    -> %-16s %s\n", s.To, s.Why)
	}
}

func main() {
	log.SetFlags(0)
	cluster := flag.String("kubernetes", "", "the cluster's accounts, roles and bindings, as JSON")
	never := flag.String("never", "", "a file with pairs that must have no way")
	flag.Parse()
	if (flag.NArg() == 1) == (*never != "") {
		log.Fatal("reach [--kubernetes=FILE] TARGET | --never=FILE")
	}
	var g reach.Graph
	var err error
	if *cluster != "" {
		g, err = reach.FromKubernetes(read(*cluster))
	} else {
		var w reach.World
		var p policy.Policy
		if err = json.Unmarshal(read("world.json"), &w); err == nil {
			p, err = policy.Read(read("policy.json"))
		}
		g = reach.FromPolicy(p, w, time.Now())
	}
	if err != nil {
		log.Fatal(err)
	}

	if *never != "" {
		pairs, bad := 0, 0
		for line := range strings.Lines(string(read(*never))) {
			from, to, ok := strings.Cut(strings.TrimSpace(line), " -> ")
			if !ok {
				log.Fatalf("%s: not a pair: %q", *never, line)
			}
			pairs++
			if way := g.Way(from, to); way != nil {
				bad++
				show(from, way)
			}
		}
		fmt.Printf("%d pairs, %d with a way that shouldn't be there\n", pairs, bad)
		if bad > 0 || pairs == 0 {
			os.Exit(1)
		}
		return
	}

	var whos []string
	for who := range g {
		whos = append(whos, who)
	}
	slices.Sort(whos)
	system := 0
	for _, who := range whos {
		way := g.Way(who, flag.Arg(0))
		switch {
		case way == nil:
		case strings.HasPrefix(who, "kube-system/"), strings.Contains(who, ":system:"):
			system++
		default:
			show(who, way)
		}
	}
	if system > 0 {
		fmt.Printf("and %d that belong to Kubernetes itself\n", system)
	}
}
~~~

The second half of this package reads a cluster. You'll need it in step 4, but the command uses it already:

<!-- file: internal/reach/kubernetes.go -->
~~~go
package reach

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
)

type rule struct {
	Verbs         []string `json:"verbs"`
	Groups        []string `json:"apiGroups"`
	Resources     []string `json:"resources"`
	ResourceNames []string `json:"resourceNames"`
}

type object struct {
	Kind     string `json:"kind"`
	Metadata struct {
		Name      string `json:"name"`
		Namespace string `json:"namespace"`
	} `json:"metadata"`
	Rules   []rule `json:"rules"`
	RoleRef struct {
		Kind string `json:"kind"`
		Name string `json:"name"`
	} `json:"roleRef"`
	Subjects []struct {
		Kind      string `json:"kind"`
		Name      string `json:"name"`
		Namespace string `json:"namespace"`
	} `json:"subjects"`
}

// Boss is somebody who may do everything in the cluster.
const Boss = "the whole cluster"

func has(list []string, want string) bool {
	return slices.Contains(list, want) || slices.Contains(list, "*")
}

func (r rule) can(verb, group, resource string) bool {
	return has(r.Verbs, verb) && has(r.Groups, group) && has(r.Resources, resource)
}

// starts lists what makes a new Pod, one way or the other. A Pod runs as any service account of its namespace.
var starts = [][2]string{{"", "pods"}, {"", "replicationcontrollers"}, {"apps", "deployments"}, {"apps", "daemonsets"}, {"apps", "statefulsets"}, {"apps", "replicasets"}, {"batch", "jobs"}, {"batch", "cronjobs"}}

// FromKubernetes reads the output of kubectl get serviceaccounts,roles,rolebindings,clusterroles,clusterrolebindings -A -o json.
func FromKubernetes(data []byte) (Graph, error) {
	var all struct {
		Items []object `json:"items"`
	}
	if err := json.Unmarshal(data, &all); err != nil {
		return nil, err
	}
	rules, accounts := map[string][]rule{}, map[string][]string{}
	account := func(namespace, name string) string { return namespace + "/" + name }
	for _, o := range all.Items {
		switch o.Kind {
		case "Role", "ClusterRole":
			rules[o.Kind+" "+o.Metadata.Namespace+"/"+o.Metadata.Name] = o.Rules
		case "ServiceAccount":
			accounts[o.Metadata.Namespace] = append(accounts[o.Metadata.Namespace], account(o.Metadata.Namespace, o.Metadata.Name))
		}
	}
	g := Graph{}
	for _, o := range all.Items {
		if o.Kind != "RoleBinding" && o.Kind != "ClusterRoleBinding" {
			continue
		}
		from := o.RoleRef.Kind + " " + o.Metadata.Namespace + "/" + o.RoleRef.Name
		if o.RoleRef.Kind == "ClusterRole" {
			from = "ClusterRole /" + o.RoleRef.Name
		}
		where := []string{o.Metadata.Namespace}
		if o.Kind == "ClusterRoleBinding" {
			where = nil
			for namespace := range accounts {
				where = append(where, namespace)
			}
			slices.Sort(where)
		}
		for _, s := range o.Subjects {
			who := strings.ToLower(s.Kind) + ":" + s.Name
			if s.Kind == "ServiceAccount" {
				who = account(s.Namespace, s.Name)
			}
			for _, r := range rules[from] {
				follow(g, who, o.RoleRef.Name, r, o.Kind == "ClusterRoleBinding", where, accounts)
			}
		}
	}
	return g, nil
}

func follow(g Graph, who, role string, r rule, everywhere bool, where []string, accounts map[string][]string) {
	say := func(what string) string { return fmt.Sprintf("%s (role %s)", what, role) }
	if everywhere {
		switch {
		case r.can("*", "*", "*"):
			g.Add(who, Boss, say("may do everything"))
		case r.can("impersonate", "", "users") || r.can("impersonate", "", "groups"):
			g.Add(who, Boss, say("may act as any user"))
		case r.can("bind", "rbac.authorization.k8s.io", "clusterroles") && r.can("create", "rbac.authorization.k8s.io", "clusterrolebindings"),
			r.can("escalate", "rbac.authorization.k8s.io", "clusterroles"):
			g.Add(who, Boss, say("may hand out rights that it doesn't have"))
		}
	}
	for _, namespace := range where {
		for _, to := range accounts[namespace] {
			_, name, _ := strings.Cut(to, "/")
			named := len(r.ResourceNames) == 0 || slices.Contains(r.ResourceNames, name)
			for _, s := range starts {
				if r.can("create", s[0], s[1]) {
					g.Add(who, to, say("may create "+s[1]+" in "+namespace))
				}
			}
			if named && r.can("create", "", "serviceaccounts/token") {
				g.Add(who, to, say("may ask for its token"))
			}
			if named && r.can("impersonate", "", "serviceaccounts") {
				g.Add(who, to, say("may act as it"))
			}
		}
	}
}
~~~

<!-- file: internal/reach/reach_test.go -->
~~~go
package reach

import (
	"strings"
	"testing"
	"time"

	"keys/internal/policy"
)

func TestWay(t *testing.T) {
	g := Graph{}
	g.Add("a", "b", "1")
	g.Add("b", "c", "2")
	g.Add("c", "a", "a circle")
	g.Add("a", "d", "3")
	g.Add("d", "e", "4")
	g.Add("c", "e", "5")
	if way := g.Way("a", "e"); len(way) != 2 || way[0].To != "d" {
		t.Errorf("not the shortest: %v", way)
	}
	if way := g.Way("e", "a"); way != nil {
		t.Errorf("there's no way back: %v", way)
	}
}

func TestAConditionThatIsSometimesTrueCounts(t *testing.T) {
	p, err := policy.Read([]byte(`{"statements": [{"name": "night", "effect": "allow", "who": ["bob"], "actions": ["write"], "on": ["policy"], "when": {"from": "02:00", "to": "03:00", "ticket": true}}]}`))
	if err != nil {
		t.Fatal(err)
	}
	var w World
	w.Who = []string{"bob", "eve"}
	w.Becomes = append(w.Becomes, struct {
		Action string   `json:"action"`
		On     string   `json:"on"`
		To     []string `json:"to"`
	}{"write", "policy", []string{"boss"}})
	g := FromPolicy(p, w, time.Now())
	if g.Way("bob", "boss") == nil || g.Way("eve", "boss") != nil {
		t.Errorf("%v", g)
	}
}

const accounts = `{"kind": "ServiceAccount", "metadata": {"name": "small", "namespace": "a"}}, {"kind": "ServiceAccount", "metadata": {"name": "large", "namespace": "a"}},
	{"kind": "ServiceAccount", "metadata": {"name": "other", "namespace": "b"}},
	{"kind": "ClusterRole", "metadata": {"name": "all"}, "rules": [{"verbs": ["*"], "apiGroups": ["*"], "resources": ["*"]}]}`

func TestKubernetes(t *testing.T) {
	bind := func(kind, role string) string {
		return `{"kind": "` + kind + `", "metadata": {"name": "x", "namespace": "a"}, "roleRef": {"kind": "` + role + `", "name": "r"}, "subjects": [{"kind": "ServiceAccount", "name": "small", "namespace": "a"}]}`
	}
	for name, c := range map[string]struct {
		rule, kind string
		large      bool // can it become a/large?
		other      bool // and b/other?
		boss       bool
	}{
		"nothing":           {`"get"], "apiGroups": [""], "resources": ["pods"`, "Role", false, false, false},
		"pods":              {`"create"], "apiGroups": [""], "resources": ["pods"`, "Role", true, false, false},
		"pods everywhere":   {`"create"], "apiGroups": [""], "resources": ["pods"`, "ClusterRole", true, true, false},
		"cron jobs":         {`"*"], "apiGroups": ["batch"], "resources": ["cronjobs"`, "Role", true, false, false},
		"wrong group":       {`"create"], "apiGroups": ["apps"], "resources": ["pods"`, "Role", false, false, false},
		"one token":         {`"create"], "apiGroups": [""], "resourceNames": ["large"], "resources": ["serviceaccounts/token"`, "ClusterRole", true, false, false},
		"any user":          {`"impersonate"], "apiGroups": [""], "resources": ["users"`, "ClusterRole", false, false, true},
		"every right":       {`"*"], "apiGroups": ["*"], "resources": ["*"`, "ClusterRole", true, true, true},
		"every right in it": {`"*"], "apiGroups": ["*"], "resources": ["*"`, "Role", true, false, false},
	} {
		role := `{"kind": "` + c.kind + `", "metadata": {"name": "r"` + map[string]string{"Role": `, "namespace": "a"`}[c.kind] + `}, "rules": [{"verbs": [` + c.rule + `]}]}`
		g, err := FromKubernetes([]byte(`{"items": [` + strings.Join([]string{accounts, role, bind(c.kind+"Binding", c.kind)}, ",") + `]}`))
		if err != nil {
			t.Fatal(name, err)
		}
		for to, want := range map[string]bool{"a/large": c.large, "b/other": c.other, Boss: c.boss} {
			if got := g.Way("a/small", to) != nil; got != want {
				t.Errorf("%s: a/small becomes %s: %v, not %v", name, to, got, want)
			}
		}
	}
}
~~~

<!-- run: go vet ./... && go test -count=1 ./internal/reach && go build -o bin/ ./cmd/... && bin/reach role/can_bill -->

~~~bash
go vet ./... && go test -count=1 ./internal/reach
go build -o bin/ ./cmd/...
bin/reach role/can_bill
~~~

~~~text
$ go vet ./... && go test -count=1 ./internal/reach
ok  	keys/internal/reach	0.014s
$ go build -o bin/ ./cmd/...
$ bin/reach role/can_bill
billing, in 1
    -> role/can_bill    login role/can_bill, allowed by billing-bills
deployer, in 2
    -> billing          write entries, allowed by deployer-puts-new-programs-in-place
    -> role/can_bill    login role/can_bill, allowed by billing-bills
person/ada, in 1
    -> role/can_bill    login role/can_bill, allowed by admins-do-everything
person/bob, in 3
    -> deployer         run pipeline, allowed by bob-starts-the-pipeline
    -> billing          write entries, allowed by deployer-puts-new-programs-in-place
    -> role/can_bill    login role/can_bill, allowed by billing-bills
~~~

There's Bob, three steps away from the invoices, and each step names the statement that allows it.

### Step 3. Cut it, and keep it cut

Which arrow should go? Bob needs the pipeline, that's his work. The pipeline has to put programs in place. But it doesn't have to say *who they are*. If a person writes the new hash into the entries, after having looked at the change, then Bob needs a second person. That's all that "four eyes" means.

Write the pairs down first, and see the check fail:

<!-- file: never-ways.txt -->
~~~text
person/bob -> role/can_bill
person/guest -> role/can_work
worker -> role/can_bill
worker -> deployer
~~~

<!-- run: { bin/reach --never=never-ways.txt || echo "exit $?"; } && sed -i 's|"on": \["program/\*", "entries"\]|"on": ["program/*"]|' policy.json && bin/reach --never=never-ways.txt && bin/reach role/can_bill -->

~~~bash
bin/reach --never=never-ways.txt || echo "exit $?"
sed -i 's|"on": \["program/\*", "entries"\]|"on": ["program/*"]|' policy.json
bin/reach --never=never-ways.txt
bin/reach role/can_bill
~~~

~~~text
$ bin/reach --never=never-ways.txt || echo "exit $?"
person/bob, in 3
    -> deployer         run pipeline, allowed by bob-starts-the-pipeline
    -> billing          write entries, allowed by deployer-puts-new-programs-in-place
    -> role/can_bill    login role/can_bill, allowed by billing-bills
4 pairs, 1 with a way that shouldn't be there
exit 1
$ sed -i 's|"on": \["program/\*", "entries"\]|"on": ["program/*"]|' policy.json
$ bin/reach --never=never-ways.txt
4 pairs, 0 with a way that shouldn't be there
$ bin/reach role/can_bill
billing, in 1
    -> role/can_bill    login role/can_bill, allowed by billing-bills
person/ada, in 1
    -> role/can_bill    login role/can_bill, allowed by admins-do-everything
~~~

Ada still can, and that's right: somebody has to be able to. But now you know it's *one* person, and you know whose laptop you have to look after best.

`never.txt` asks about single rights, and `never-ways.txt` asks about chains. Run both each time the policy changes.

### Step 4. The same question for a cluster

Kubernetes has the same problem in a larger size. A few of its arrows:

| The right | What it makes of you |
|---|---|
| create Pods in a namespace | **every service account of that namespace.** You choose the name in the Pod, and find its token inside |
| create Deployments, Jobs, CronJobs | the same, with one more step |
| create `serviceaccounts/token` | that account, without a Pod |
| `impersonate` | whoever you say you are |
| `bind` or `escalate` on roles | whoever has the rights that you now give yourself |

The first line surprises most people. RBAC has no way to say "may create Pods, but only as `export`".

Start a cluster, with its own kubeconfig, so that no command here can reach another one:

~~~bash
export KUBECONFIG="$PWD/run/kubeconfig"
mkdir -p run && kind create cluster --name keys
~~~

Here are two teams' namespaces. The comment at each role is what somebody said when they asked for it:

<!-- file: ops/cluster/before.yaml -->
~~~yaml
# The team's namespaces as they've grown: each right was given for a reason.
apiVersion: v1
kind: Namespace
metadata: {name: shop}
---
apiVersion: v1
kind: Namespace
metadata: {name: tools}
---
apiVersion: v1
kind: ServiceAccount
metadata: {name: web, namespace: shop}
---
apiVersion: v1
kind: ServiceAccount
metadata: {name: billing, namespace: shop}
---
apiVersion: v1
kind: ServiceAccount
metadata: {name: restarter, namespace: shop}
---
apiVersion: v1
kind: ServiceAccount
metadata: {name: installer, namespace: tools}
---
apiVersion: v1
kind: ServiceAccount
metadata: {name: reporter, namespace: tools}
---
apiVersion: v1
kind: Secret
metadata: {name: invoices, namespace: shop}
stringData: {key: only-for-billing}
---
# "The web page shows how many Pods are running, and starts one for each export."
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: {name: exports, namespace: shop}
rules:
- {apiGroups: [""], resources: [pods], verbs: [get, list, create, delete]}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: {name: web-exports, namespace: shop}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: Role, name: exports}
subjects: [{kind: ServiceAccount, name: web, namespace: shop}]
---
# "Billing reads its key itself."
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: {name: read-invoices-key, namespace: shop}
rules:
- {apiGroups: [""], resources: [secrets], resourceNames: [invoices], verbs: [get]}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: {name: billing-key, namespace: shop}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: Role, name: read-invoices-key}
subjects: [{kind: ServiceAccount, name: billing, namespace: shop}]
---
# "It restarts what hangs."
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: {name: restart, namespace: shop}
rules:
- {apiGroups: [apps], resources: [deployments], verbs: [get, list, patch]}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: {name: restarter, namespace: shop}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: Role, name: restart}
subjects: [{kind: ServiceAccount, name: restarter, namespace: shop}]
---
# "The installer sets up new tools. Somebody was in a hurry."
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata: {name: installer}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: cluster-admin}
subjects: [{kind: ServiceAccount, name: installer, namespace: tools}]
---
# "The reporter starts a report every night."
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: {name: reports, namespace: tools}
rules:
- {apiGroups: [batch], resources: [jobs, cronjobs], verbs: [get, list, create]}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: {name: reporter, namespace: tools}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: Role, name: reports}
subjects: [{kind: ServiceAccount, name: reporter, namespace: tools}]
~~~

<!-- file: ops/cluster/rights.sh -->
~~~bash
#!/usr/bin/env bash
# Writes down who has which rights in the cluster: run/rights.json. No secrets are in it.
set -euo pipefail
cd "$(dirname "$0")/../.."
mkdir -p run
kubectl get serviceaccounts,roles,rolebindings,clusterroles,clusterrolebindings -A -o json > run/rights.json
~~~

~~~bash
chmod +x ops/cluster/rights.sh
kubectl apply -f ops/cluster/before.yaml
ops/cluster/rights.sh
bin/reach --kubernetes=run/rights.json "the whole cluster"
bin/reach --kubernetes=run/rights.json shop/billing
~~~

~~~text
$ bin/reach --kubernetes=run/rights.json "the whole cluster"
group:kubeadm:cluster-admins, in 1
    -> the whole cluster may do everything (role cluster-admin)
tools/installer, in 1
    -> the whole cluster may do everything (role cluster-admin)
tools/reporter, in 2
    -> tools/installer  may create jobs in tools (role reports)
    -> the whole cluster may do everything (role cluster-admin)
and 11 that belong to Kubernetes itself
$ bin/reach --kubernetes=run/rights.json shop/billing
group:kubeadm:cluster-admins, in 1
    -> shop/billing     may create pods in shop (role cluster-admin)
shop/web, in 1
    -> shop/billing     may create pods in shop (role exports)
tools/installer, in 1
    -> shop/billing     may create pods in shop (role cluster-admin)
tools/reporter, in 2
    -> tools/installer  may create jobs in tools (role reports)
    -> shop/billing     may create pods in shop (role cluster-admin)
and 10 that belong to Kubernetes itself
~~~

`reporter` may start reports, and nothing else. It's two steps away from everything. `kubeadm:cluster-admins` is you: that's the group in your kubeconfig.

## Break it

The tool doesn't name `restarter` for billing. It may only *patch* Deployments, and nobody creates anything. Is it harmless? Don't believe the tool. Ask the cluster:

~~~bash
kubectl -n shop create deployment page --image=busybox:1.36 -- sleep 1d
kubectl -n shop patch deployment page --as=system:serviceaccount:shop:restarter --dry-run=server \
  -p '{"spec":{"template":{"spec":{"serviceAccountName":"billing"}}}}' \
  -o jsonpath='runs as {.spec.template.spec.serviceAccountName}{"\n"}'
~~~

~~~text
runs as billing
~~~

`--as` asks as somebody else, and `--dry-run=server` goes through every check and then changes nothing. So `restarter` may turn any Deployment into one that runs as billing. **The tool was wrong, and it was wrong in the quiet direction.** An arrow was missing.

Put it in. And while you're there: whoever may go *into* a running Pod finds the token there, too.

<!-- edit: internal/reach/kubernetes.go -->
~~~go
// starts lists what makes a new Pod, one way or the other. A Pod runs as any service account of its namespace.
~~~
~~~go
// starts lists what makes a new Pod, one way or the other. A Pod runs as any service account of its namespace.
// Changing one of these is as good as creating it: the change can say whom the next Pod runs as.
~~~

<!-- edit: internal/reach/kubernetes.go -->
~~~go
				if r.can("create", s[0], s[1]) {
					g.Add(who, to, say("may create "+s[1]+" in "+namespace))
~~~
~~~go
				for _, verb := range []string{"create", "update", "patch"} {
					if r.can(verb, s[0], s[1]) {
						g.Add(who, to, say("may "+verb+" "+s[1]+" in "+namespace))
					}
				}
			}
			for _, inside := range []string{"pods/exec", "pods/attach", "pods/ephemeralcontainers"} {
				if slices.ContainsFunc([]string{"get", "create", "update", "patch"}, func(verb string) bool { return r.can(verb, "", inside) }) {
					g.Add(who, to, say("may go into Pods in "+namespace+": "+inside))
~~~

<!-- edit: internal/reach/reach_test.go -->
~~~go
		"cron jobs":         {`"*"], "apiGroups": ["batch"], "resources": ["cronjobs"`, "Role", true, false, false},
~~~
~~~go
		"cron jobs":         {`"*"], "apiGroups": ["batch"], "resources": ["cronjobs"`, "Role", true, false, false},
		"changes":           {`"patch"], "apiGroups": ["apps"], "resources": ["deployments"`, "Role", true, false, false},
		"goes inside":       {`"get"], "apiGroups": [""], "resources": ["pods/exec"`, "Role", true, false, false},
~~~

<!-- run: go vet ./... && go test -count=1 ./internal/reach && go build -o bin/ ./cmd/reach -->

~~~bash
go vet ./... && go test -count=1 ./internal/reach && go build -o bin/ ./cmd/reach
~~~

~~~text
$ go vet ./... && go test -count=1 ./internal/reach && go build -o bin/ ./cmd/reach
ok  	keys/internal/reach	0.009s
~~~

~~~text
$ bin/reach --kubernetes=run/rights.json shop/billing
group:kubeadm:cluster-admins, in 1
    -> shop/billing     may create pods in shop (role cluster-admin)
shop/restarter, in 1
    -> shop/billing     may patch deployments in shop (role restart)
shop/web, in 1
    -> shop/billing     may create pods in shop (role exports)
tools/installer, in 1
    -> shop/billing     may create pods in shop (role cluster-admin)
tools/reporter, in 2
    -> tools/installer  may create jobs in tools (role reports)
    -> shop/billing     may create pods in shop (role cluster-admin)
and 13 that belong to Kubernetes itself
~~~

Keep the cluster for [lesson 04](04-a-pod-that-stays-a-pod.md). There you'll cut these arrows.

## Check it

1. `reach` says that nobody can become `billing`. What do you know, and what don't you know?
2. Somebody may create *and* read Secrets in a namespace, but no Pods. Are they stuck?
3. `ever` counts a right that's only there at night. Can that make the tool cry wolf?

<details><summary>Answers</summary>

1. That there's no way over the arrows that the tool knows. An arrow that nobody has written down is still missing, like `patch` was. That's why the next lesson asks the cluster itself.
2. No. A Secret of the type `kubernetes.io/service-account-token` with the name of an account gets a token for it, filled in by Kubernetes. They create one and read it. It's a good exercise to add this arrow; both verbs may be in different rules.
3. Yes. Two rights in a chain may never be there at the same hour. That's the right kind of mistake for this tool: a wrong alarm costs you a look, a missed way costs more.

</details>

**Explain it:** Why isn't Bob's way in the table of lesson 02? Why does the right to create Pods give you more than Pods? Why can the tool prove a way and not the absence of one?

**Read.** The Kubernetes documentation has a page on [*RBAC good practices*](https://kubernetes.io/docs/concepts/security/rbac-good-practices/). Its part on "privilege escalation risks" is a list of arrows. Compare it with `follow`: which ones does your tool still miss?
