# Let other teams ship by themselves

> About 7 hours · Optional, for platform work · Builds on [Enforce the deployment boundary](../lessons/10-enforce-the-deployment-boundary.md), and best after [Let the cluster follow Git](let-the-cluster-follow-git.md) · Runs on your machine. Only the steps without a cluster are checked in our CI

## The problem

You can ship now: probes, limits, rights, network rules. That took you weeks. Next door, there are 30 teams who also want to ship, and they don't have weeks. They have a cart, a search and a page.

So they ask you. Each new app is a ticket, and you're the queue. Or they copy the YAML of another team. Then there are 30 copies of it, each a little different, and when you find a mistake in the original, you've got 30 to repair. Nobody knows which are which.

## The mental model

- **A platform is a product, and the other teams are its customers.** They're allowed to say no to it. If your road is worse than their own YAML, they'll walk across the field.
- **A team says what only a team can know:** which image, how big, who may call it, whom to wake up. That's four lines. All the rest is the same for everybody, and it's yours.
- **There's a road, and there's a law.** The road is comfortable, and one may leave it. The law holds everywhere, and the cluster checks it, not your program. Mixing up the two gives you either a prison or a mess.
- **Whoever changes the road, changes it for 30 teams at once.** That's the good thing about it, and the dangerous one.

People call the road a **golden path** or a **paved road**, and a whole system around it an **internal developer platform**.

## The pattern

A few lines in, all YAML out. The team's part runs with the team's rights. The cluster keeps the law. A new template goes to a few teams first. And there's an exit, with a reason and a date.

## Build it

You need `kind`, Docker, Go and `kubectl`, as in the lessons before.

~~~bash
mkdir ~/teams-lab && cd ~/teams-lab
~~~

### Step 1. What may a team say?

<!-- file: go.mod -->
~~~text
module teams

go 1.27
~~~

<!-- file: ship/app.go -->
~~~go
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
)

// App is all that a team has to say about its app. Everything else is our work.
type App struct {
	Team, Name string   `json:"-"` // from the path: apps/TEAM/NAME.json
	Image      string   `json:"image"`
	Size       string   `json:"size"`    // small or large
	OnCall     string   `json:"on_call"` // whom to wake up
	Callers    []string `json:"callers"` // teams that may call it
	Health     string   `json:"health"`  // the page that says whether it's well

	// The way off the road: a YAML file of their own, with a reason and an end.
	Own   string `json:"own"`
	Why   string `json:"why"`
	Until string `json:"until"`

	Replicas    int    `json:"-"`
	Memory, CPU string `json:"-"`
}

var (
	// These words end up in YAML. So they can't have a quote, a brace or a new line in them.
	word  = regexp.MustCompile(`^[a-z][a-z0-9-]{0,29}$`)
	image = regexp.MustCompile(`^[a-z0-9][a-z0-9./-]*(:[a-z0-9][a-z0-9.-]*|@sha256:[0-9a-f]{64})$`)
	page  = regexp.MustCompile(`^/[a-z0-9/-]*$`)
)

func (a *App) check(today string) error {
	switch {
	case !word.MatchString(a.Team) || !word.MatchString(a.Name):
		return fmt.Errorf("a name has small letters, digits and dashes, and at most 30 of them")
	case !word.MatchString(a.OnCall):
		return fmt.Errorf("on_call: who gets up at night if it breaks?")
	case a.Own != "":
		if len(a.Why) < 20 {
			return fmt.Errorf("why: tell us in a sentence why the road doesn't fit. Perhaps we can make it wider")
		}
		if _, err := time.Parse(time.DateOnly, a.Until); err != nil {
			return fmt.Errorf("until: a day, like 2027-03-31")
		}
		if a.Until < today {
			return fmt.Errorf("you wanted to be back on the road by %s. Come back, or tell us a new day", a.Until)
		}
		if a.Own != filepath.Base(a.Own) || !strings.HasSuffix(a.Own, ".yaml") {
			return fmt.Errorf("own: a YAML file next to this one")
		}
		return nil
	case !image.MatchString(a.Image) || strings.HasSuffix(a.Image, ":latest"):
		return fmt.Errorf("image %q: it needs a version, and latest isn't one", a.Image)
	case !page.MatchString(a.Health):
		return fmt.Errorf("health %q: a page, like /health", a.Health)
	}
	switch a.Size {
	case "small":
		a.Replicas, a.CPU, a.Memory = 1, "10m", "32Mi"
	case "large":
		a.Replicas, a.CPU, a.Memory = 3, "100m", "128Mi"
	default:
		return fmt.Errorf("size %q: small or large", a.Size)
	}
	for _, c := range a.Callers {
		if !word.MatchString(c) {
			return fmt.Errorf("callers: %q isn't a team", c)
		}
	}
	return nil
}

// readAll reads apps/TEAM/NAME.json. It tells all mistakes at once: nobody likes to hear them one by one.
func readAll(dir, today string) ([]App, error) {
	paths, _ := filepath.Glob(filepath.Join(dir, "*", "*.json"))
	slices.Sort(paths)
	var all []App
	var problems []string
	for _, path := range paths {
		a := App{Team: filepath.Base(filepath.Dir(path)), Name: strings.TrimSuffix(filepath.Base(path), ".json"), Health: "/"}
		file, err := os.Open(path)
		if err != nil {
			return nil, err
		}
		in := json.NewDecoder(file)
		in.DisallowUnknownFields() // "replicsa" is a mistake, and not something to pass over in silence
		err = in.Decode(&a)
		file.Close()
		if err == nil {
			err = a.check(today)
		}
		if err != nil {
			problems = append(problems, fmt.Sprintf("%s: %v", path, err))
		}
		all = append(all, a)
	}
	if len(problems) > 0 {
		return nil, fmt.Errorf("%s", strings.Join(problems, "\n"))
	}
	return all, nil
}
~~~

Read the messages, and not only the code. For 30 teams, these messages *are* your platform. "Invalid value" makes them write a ticket. "It needs a version, and latest isn't one" doesn't.

And look at the three patterns at the top. These words will stand in the middle of YAML soon. If somebody could write a new line into the name of an image, then they could write everything that comes after it, too.

### Step 2. All the rest

First the place of a team in the cluster, which *you* give it:

<!-- file: templates/v1/team.yaml -->
~~~yaml
apiVersion: v1
kind: Namespace
metadata:
  name: {{.Team}}
  labels: {ship/team: {{.Team}}, pod-security.kubernetes.io/enforce: restricted}
---
apiVersion: v1
kind: ResourceQuota
metadata: {name: share, namespace: {{.Team}}}
spec: {hard: {pods: "20", limits.memory: 2Gi}}
---
# What the team can do, with ship or with its own hands. Only in here, and not to its share or its doors.
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: {name: team, namespace: {{.Team}}}
rules:
  - {apiGroups: [apps], resources: [deployments], verbs: [get, list, watch, create, patch, delete]}
  - {apiGroups: [apps], resources: [replicasets], verbs: [get, list, watch]}
  - {apiGroups: [""], resources: [services, configmaps, secrets], verbs: [get, list, watch, create, patch, delete]}
  - {apiGroups: [""], resources: [pods, pods/log, events], verbs: [get, list, watch]}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: {name: team, namespace: {{.Team}}}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: Role, name: team}
subjects: [{apiGroup: rbac.authorization.k8s.io, kind: Group, name: team-{{.Team}}}]
---
# Every door is closed until an app says who may come in.
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: closed, namespace: {{.Team}}}
spec: {podSelector: {}, policyTypes: [Ingress]}
~~~

Each app has a door in there. You open it for those whom the team has named:

<!-- file: templates/v1/door.yaml -->
~~~yaml
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: {{.Name}}, namespace: {{.Team}}}
spec:
  podSelector: {matchLabels: {app: {{.Name}}}}
  policyTypes: [Ingress]
  ingress:
    - from:
        - podSelector: {}
        {{- range .Callers}}
        - namespaceSelector: {matchLabels: {ship/team: {{.}}}}
        {{- end}}
~~~

And then the app. You know each of these lines. The team doesn't have to:

<!-- file: templates/v1/app.yaml -->
~~~yaml
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{.Name}}
  namespace: {{.Team}}
  labels: {app: {{.Name}}, ship/on-call: {{.OnCall}}}
spec:
  replicas: {{.Replicas}}
  selector: {matchLabels: {app: {{.Name}}}}
  strategy: {rollingUpdate: {maxUnavailable: 0, maxSurge: 1}} # the old one stays until the new one is well
  template:
    metadata: {labels: {app: {{.Name}}}}
    spec:
      automountServiceAccountToken: false
      securityContext: {runAsNonRoot: true, runAsUser: 10001, seccompProfile: {type: RuntimeDefault}}
      containers:
        - name: app
          image: {{.Image}}
          env: [{name: NAME, value: {{.Team}}/{{.Name}}}]
          ports: [{containerPort: 8080}]
          readinessProbe: {httpGet: {path: {{.Health}}, port: 8080}, periodSeconds: 1}
          resources: {requests: {cpu: {{.CPU}}, memory: {{.Memory}}}, limits: {memory: {{.Memory}}}}
          securityContext: {allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: {drop: [ALL]}}
---
apiVersion: v1
kind: Service
metadata: {name: {{.Name}}, namespace: {{.Team}}}
spec:
  selector: {app: {{.Name}}}
  ports: [{port: 80, targetPort: 8080}]
~~~

<!-- file: ship/render.go -->
~~~go
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"text/template"
)

// Rings says who gets which template. A new one goes to a few teams first.
type Rings struct {
	Now  string   `json:"now"`
	Next string   `json:"next"`
	Try  []string `json:"try"` // the teams that have the next one already
}

func (r Rings) of(team string) string {
	if slices.Contains(r.Try, team) {
		return r.Next
	}
	return r.Now
}

func readRings(path string) (Rings, error) {
	var r Rings
	data, err := os.ReadFile(path)
	if err == nil {
		err = json.Unmarshal(data, &r)
	}
	if err == nil && (!word.MatchString(r.Now) || !word.MatchString(r.Next)) {
		err = fmt.Errorf("%s: now and next are names of templates", path)
	}
	return r, err
}

// render gives two files for each team. The first is its place in the cluster, and we put it there. The second has its apps,
// and may contain YAML that the team has written. So it's applied with the team's rights, and never with ours.
func render(apps []App, rings Rings, dir, templates string) (map[string][]byte, error) {
	files := map[string][]byte{}
	for _, a := range apps {
		t, err := template.ParseGlob(filepath.Join(templates, rings.of(a.Team), "*.yaml"))
		if err != nil {
			return nil, err
		}
		add := func(file, name string) error {
			out := bytes.NewBuffer(files[file])
			err := t.ExecuteTemplate(out, name, a)
			files[file] = out.Bytes()
			return err
		}
		place, theirs := "place/"+a.Team+".yaml", "apps/"+a.Team+".yaml"
		if files[place] == nil {
			err = add(place, "team.yaml")
		}
		if err == nil {
			err = add(place, "door.yaml")
		}
		if err == nil && a.Own == "" {
			err = add(theirs, "app.yaml")
		}
		if err == nil && a.Own != "" {
			var own []byte
			own, err = os.ReadFile(filepath.Join(dir, a.Team, a.Own))
			files[theirs] = append(append(files[theirs], "---\n"...), own...)
		}
		if err != nil {
			return nil, err
		}
	}
	return files, nil
}
~~~

Why are there two files for each team? In step 6, teams may bring YAML of their own. If you applied that with *your* rights, then every team would have your rights: they'd only have to write it down. So what comes from a team is applied as that team.

<!-- file: ship/main.go -->
~~~go
// ship turns a few lines about an app into everything that the cluster needs for it.
package main

import (
	"flag"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

func main() {
	log.SetFlags(0)
	today := flag.String("today", time.Now().Format(time.DateOnly), "for tests")
	flag.Parse()
	apps, err := readAll("apps", *today)
	if err != nil {
		log.Fatal(err)
	}
	rings, err := readRings("rings.json")
	if err != nil {
		log.Fatal(err)
	}
	switch flag.Arg(0) {
	case "render":
		files, err := render(apps, rings, "apps", "templates")
		if err != nil {
			log.Fatal(err)
		}
		os.RemoveAll("out") // or else a team that has left would stay in there
		for path, yaml := range files {
			path = filepath.Join("out", path)
			if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
				log.Fatal(err)
			}
			if err := os.WriteFile(path, yaml, 0o644); err != nil {
				log.Fatal(err)
			}
		}
		fmt.Printf("%d apps, %d files\n", len(apps), len(files))
	case "rings": // the teams of each ring, one ring per line
		var first, rest []string
		for _, a := range apps {
			if ring := &rest; !slices.Contains(append(first, rest...), a.Team) {
				if slices.Contains(rings.Try, a.Team) {
					ring = &first
				}
				*ring = append(*ring, a.Team)
			}
		}
		fmt.Printf("%s\n%s\n", strings.Join(first, " "), strings.Join(rest, " "))
	case "who": // at three in the morning, nobody wants to search
		for _, a := range apps {
			if flag.Arg(1) == "" || flag.Arg(1) == a.Team+"/"+a.Name {
				fmt.Printf("%-16s wake up %-8s template %s\n", a.Team+"/"+a.Name, a.OnCall, rings.of(a.Team))
			}
		}
	case "off-road":
		for _, a := range apps {
			if a.Own != "" {
				fmt.Printf("%s/%s until %s: %s\n", a.Team, a.Name, a.Until, a.Why)
			}
		}
	default:
		log.Fatal("ship render | rings | who [TEAM/APP] | off-road")
	}
}
~~~

<!-- file: ship/ship_test.go -->
~~~go
package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const good = `{"image": "app:1", "size": "small", "on_call": "zoe"}`

func write(t *testing.T, files map[string]string) string {
	dir := t.TempDir()
	for path, text := range files {
		path = filepath.Join(dir, path)
		os.MkdirAll(filepath.Dir(path), 0o755)
		if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func TestWhatATeamMaySay(t *testing.T) {
	own := func(until string) string {
		return `{"on_call": "zoe", "own": "cart.yaml", "why": "It needs two containers in one Pod", "until": "` + until + `"}`
	}
	for _, c := range []struct{ text, problem string }{
		{good, ""},
		{strings.Replace(good, "app:1", "app", 1), "needs a version"},
		{strings.Replace(good, "app:1", "app:latest", 1), "latest isn't one"},
		{strings.Replace(good, "app:1", `app:1}\nkind: Secret`, 1), "image"}, // out of the quotes, and into the YAML
		{strings.Replace(good, "small", "huge", 1), "small or large"},
		{strings.Replace(good, "zoe", "", 1), "who gets up"},
		{strings.Replace(good, "size", "sise", 1), "unknown field"},
		{own("2027-01-31"), ""},
		{own("2026-12-31"), "back on the road by 2026-12-31"},
		{own("some day"), "a day, like"},
	} {
		_, err := readAll(write(t, map[string]string{"orders/cart.json": c.text}), "2027-01-15")
		if (err == nil) != (c.problem == "") || err != nil && !strings.Contains(err.Error(), c.problem) {
			t.Errorf("%s: %v, and not %q", c.text, err, c.problem)
		}
	}
	_, err := readAll(write(t, map[string]string{"a/x.json": "{", "b/y.json": "{"}), "2027-01-15")
	if err == nil || !strings.Contains(err.Error(), "a/x.json") || !strings.Contains(err.Error(), "b/y.json") {
		t.Errorf("not all mistakes at once: %v", err)
	}
}

func TestRingsAndRights(t *testing.T) {
	dir := write(t, map[string]string{
		"orders/cart.json": good,
		"search/find.json": `{"on_call": "sam", "own": "find.yaml", "why": "It needs two containers in one Pod", "until": "2099-01-01"}`,
		"search/find.yaml": "kind: ClusterRoleBinding\n",
		"v1/team.yaml":     "place", "v1/door.yaml": " door {{.Name}}", "v1/app.yaml": "one {{.Name}}",
		"v2/team.yaml": "place", "v2/door.yaml": " door {{.Name}}", "v2/app.yaml": "two {{.Name}}",
	})
	apps, err := readAll(dir, "2027-01-15")
	if err != nil {
		t.Fatal(err)
	}
	files, err := render(apps, Rings{Now: "v1", Next: "v2", Try: []string{"orders"}}, dir, dir)
	if err != nil {
		t.Fatal(err)
	}
	for path, want := range map[string]string{"apps/orders.yaml": "two cart", "place/orders.yaml": "place door cart", "place/search.yaml": "place door find"} {
		if string(files[path]) != want {
			t.Errorf("%s: %q, and not %q", path, files[path], want)
		}
	}
	// What a team has written itself is only in the file that's applied with the team's rights.
	if !strings.Contains(string(files["apps/search.yaml"]), "ClusterRoleBinding") || strings.Contains(string(files["place/search.yaml"]), "ClusterRoleBinding") {
		t.Errorf("the team's own YAML is in the wrong file: %q", files)
	}
}
~~~

<!-- run: go vet ./... && go test ./ship -->

~~~bash
go vet ./... && go test ./ship
~~~

~~~text
$ go vet ./... && go test ./ship
ok  	teams/ship	(cached)
~~~

### Step 3. The law

<!-- file: cluster/rules.yaml -->
~~~yaml
# What holds for every team, on the road and off it. The cluster itself checks it, whoever sends the YAML.
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicy
metadata: {name: every-app}
spec:
  failurePolicy: Fail
  matchConstraints:
    resourceRules:
      - {apiGroups: [apps], apiVersions: [v1], resources: [deployments], operations: [CREATE, UPDATE]}
  validations:
    - expression: "has(object.metadata.labels) && 'ship/on-call' in object.metadata.labels"
      message: "the label ship/on-call is missing: whom do we wake up?"
    - expression: "object.spec.template.spec.containers.all(c, has(c.resources) && has(c.resources.limits) && 'memory' in c.resources.limits)"
      message: "a container has no limit for its memory"
    - expression: "object.spec.template.spec.containers.all(c, c.image.matches('(:[^:/]+|@sha256:[0-9a-f]{64})$') && !c.image.endsWith(':latest'))"
      message: "an image has no version, or it's latest"
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicyBinding
metadata: {name: every-app}
spec:
  policyName: every-app
  validationActions: [Deny]
  matchResources: {namespaceSelector: {matchExpressions: [{key: ship/team, operator: Exists}]}}
~~~

The API server itself asks these three questions about each Deployment in a team's namespace. It doesn't matter whether it comes from your program, from Helm or from somebody's laptop. A web hook could do that, too, but it'd be one more program that can be down. This one is a few expressions, and the server has them with it.

The rest of the law is in `team.yaml` already: the label `restricted` for the Pods, the share, and the closed doors.

### Step 4. The first team

An app that says who it is, a cluster, and a way to bring everything there:

<!-- file: app/main.go -->
~~~go
// The app of every team in this lab: it says who it is. With /ask?whom=..., it asks somebody else, so that we can test who may.
package main

import (
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"time"
)

func main() {
	if len(os.Args) > 1 {
		log.Printf("%s sits here and does nothing", os.Args[1]) // for a second container in step 7
		time.Sleep(1 << 62)
	}
	client := http.Client{Timeout: 2 * time.Second}
	http.HandleFunc("/{$}", func(w http.ResponseWriter, _ *http.Request) { fmt.Fprintf(w, "I'm %s\n", os.Getenv("NAME")) })
	http.HandleFunc("/ask", func(w http.ResponseWriter, r *http.Request) {
		answer, err := client.Get("http://" + r.FormValue("whom"))
		if err != nil {
			fmt.Fprintln(w, "no answer")
			return
		}
		defer answer.Body.Close()
		io.Copy(w, answer.Body)
	})
	log.Fatal(http.ListenAndServe(":8080", nil))
}
~~~

<!-- file: lab.sh -->
~~~bash
#!/usr/bin/env bash
# lab.sh: a cluster with its rules, and an image that all teams use.
set -euo pipefail
kind create cluster --name teams --wait 90s --kubeconfig kubeconfig
CGO_ENABLED=0 go build -o bin/ ./app
printf 'FROM scratch\nCOPY bin/app /app\nENTRYPOINT ["/app"]\n' | docker build --quiet --tag app:1 -f - . > /dev/null
kind load docker-image --name teams app:1
kubectl --kubeconfig kubeconfig apply -f cluster/rules.yaml
~~~

<!-- file: rings.json -->
~~~json
{"now": "v1", "next": "v1", "try": []}
~~~

<!-- file: up.sh -->
~~~bash
#!/usr/bin/env bash
# up.sh: brings everything in out/ to the cluster, one ring after the other. If a ring doesn't get well, nobody after it gets anything.
set -euo pipefail
put() { kubectl apply --server-side --force-conflicts --field-manager=ship "$@" > /dev/null; }
while read -ra ring; do
    ((${#ring[@]})) || continue # nobody tries anything
    start=$SECONDS
    for team in "${ring[@]}"; do
        put -f "out/place/$team.yaml"
        put -f "out/apps/$team.yaml" --as=ship --as-group="team-$team"
    done
    for team in "${ring[@]}"; do
        kubectl -n "$team" rollout status deployment --timeout=20s > /dev/null 2>&1 ||
            { echo "$team isn't well after $((SECONDS - start)) s. Nobody else gets it" >&2; exit 1; }
    done
    echo "${#ring[@]} teams are well after $((SECONDS - start)) s"
done < <(bin/ship rings)
~~~

~~~bash
chmod +x *.sh
./lab.sh 2>&1 | tail -2
export KUBECONFIG=$PWD/kubeconfig
CGO_ENABLED=0 go build -o bin/ ./ship
~~~

~~~text
$ chmod +x *.sh
$ ./lab.sh 2>&1 | tail -2
validatingadmissionpolicy.admissionregistration.k8s.io/every-app created
validatingadmissionpolicybinding.admissionregistration.k8s.io/every-app created
$ export KUBECONFIG=$PWD/kubeconfig
$ CGO_ENABLED=0 go build -o bin/ ./ship
~~~

Zoe's team has a cart, and Sam's team has a page that calls it. This is all that Zoe writes:

<!-- file: apps/orders/cart.json -->
~~~json
{"image": "app:1", "size": "small", "on_call": "zoe", "callers": ["web"]}
~~~

<!-- file: apps/web/page.json -->
~~~json
{"image": "app:1", "size": "small", "on_call": "sam"}
~~~

~~~bash
bin/ship render
wc -l apps/orders/cart.json out/*/orders.yaml
./up.sh
~~~

~~~text
$ bin/ship render
2 apps, 4 files
$ wc -l apps/orders/cart.json out/*/orders.yaml
   1 apps/orders/cart.json
  31 out/apps/orders.yaml
  43 out/place/orders.yaml
  75 total
$ ./up.sh
2 teams are well after 2 s
~~~

One line has become more than seventy, and in a few seconds, there's a team where there was nothing. Do the doors work?

<!-- file: ask.sh -->
~~~bash
#!/usr/bin/env bash
# ask.sh TEAM APP [WHOM]: asks an app who it is, or lets it ask somebody else.
kubectl get --raw "/api/v1/namespaces/$1/services/$2:80/proxy/${3:+ask?whom=$3}"
~~~

~~~bash
chmod +x ask.sh
./ask.sh orders cart
./ask.sh web page cart.orders
./ask.sh orders cart page.web
~~~

~~~text
$ chmod +x ask.sh
$ ./ask.sh orders cart
I'm orders/cart
$ ./ask.sh web page cart.orders
no answer
$ ./ask.sh orders cart page.web
no answer
~~~

The page may call the cart. The cart may not call the page, for Sam hasn't said so.

### Step 5. What can Zoe do with her own hands?

She's awake at three in the morning, and she doesn't want to ask you for anything. `--as` lets you try it with her rights:

~~~bash
kubectl -n orders logs deployment/cart --as=zoe --as-group=team-orders > /dev/null && echo "she can read her logs"
kubectl -n orders rollout restart deployment/cart --as=zoe --as-group=team-orders
kubectl -n web delete deployment page --as=zoe --as-group=team-orders || true
kubectl -n orders delete networkpolicy closed --as=zoe --as-group=team-orders || true
kubectl -n orders create deployment quick --image=app:latest --as=zoe --as-group=team-orders 2>&1 | grep -o "denied request.*"
~~~

~~~text
$ kubectl -n orders logs deployment/cart --as=zoe --as-group=team-orders > /dev/null && echo "she can read her logs"
she can read her logs
$ kubectl -n orders rollout restart deployment/cart --as=zoe --as-group=team-orders
deployment.apps/cart restarted
$ kubectl -n web delete deployment page --as=zoe --as-group=team-orders || true
Error from server (Forbidden): deployments.apps "page" is forbidden: User "zoe" cannot delete resource "deployments" in API group "apps" in the namespace "web"
$ kubectl -n orders delete networkpolicy closed --as=zoe --as-group=team-orders || true
Error from server (Forbidden): networkpolicies.networking.k8s.io "closed" is forbidden: User "zoe" cannot delete resource "networkpolicies" in API group "networking.k8s.io" in the namespace "orders"
$ kubectl -n orders create deployment quick --image=app:latest --as=zoe --as-group=team-orders 2>&1 | grep -o "denied request.*"
denied request: the label ship/on-call is missing: whom do we wake up?
~~~

The last one is the law at work. She's allowed to make a Deployment, and she's off your road. It holds there, too.

### Step 6. Thirty teams, and a better road

<!-- file: many.sh -->
~~~bash
#!/usr/bin/env bash
# many.sh: 28 more teams, so that a change is as much work as in a real company.
for n in $(seq -w 28); do
    mkdir -p "apps/team-$n"
    echo '{"image": "app:1", "size": "small", "on_call": "somebody", "callers": ["web"]}' > "apps/team-$n/app.json"
done
~~~

~~~bash
chmod +x many.sh
./many.sh
bin/ship render
./up.sh
bin/ship who orders/cart
~~~

~~~text
$ chmod +x many.sh
$ ./many.sh
$ bin/ship render
30 apps, 60 files
$ ./up.sh
30 teams are well after 29 s
$ bin/ship who orders/cart
orders/cart      wake up zoe      template v1
~~~

And now you've learned something. When a Pod ends, the others need a moment to notice, and in this moment, requests get lost. A pause of five seconds before the end repairs that, and all 30 teams should get it. While you're at it, you tidy up a second line. That's how it always goes:

~~~bash
cp -r templates/v1 templates/v2
sed -i 's|^          readinessProbe: .*|          lifecycle: {preStop: {sleep: {seconds: 5}}} # the others need a moment to notice that we leave\n          readinessProbe: {httpGet: {path: /healthz, port: 8080}, periodSeconds: 1}|' templates/v2/app.yaml
diff templates/v1/app.yaml templates/v2/app.yaml || true
~~~

~~~text
$ cp -r templates/v1 templates/v2
$ sed -i 's|^          readinessProbe: .*|          lifecycle: {preStop: {sleep: {seconds: 5}}} # the others need a moment to notice that we leave\n          readinessProbe: {httpGet: {path: /healthz, port: 8080}, periodSeconds: 1}|' templates/v2/app.yaml
$ diff templates/v1/app.yaml templates/v2/app.yaml || true
22c22,23
<           readinessProbe: {httpGet: {path: {{.Health}}, port: 8080}, periodSeconds: 1}
---
>           lifecycle: {preStop: {sleep: {seconds: 5}}} # the others need a moment to notice that we leave
>           readinessProbe: {httpGet: {path: /healthz, port: 8080}, periodSeconds: 1}
~~~

Zoe's team and team 07 have said that they'd like to try new things first:

<!-- file: rings.json -->
~~~json
{"now": "v1", "next": "v2", "try": ["orders", "team-07"]}
~~~

~~~bash
bin/ship render
./up.sh || true
kubectl -n orders get pods --no-headers
./ask.sh web page cart.orders
~~~

~~~text
$ bin/ship render
30 apps, 60 files
$ ./up.sh || true
orders isn't well after 22 s. Nobody else gets it
$ kubectl -n orders get pods --no-headers
cart-67d455547c-pk4dd   1/1   Running   0     53s
cart-6c87f8d8b8-hcktg   0/1   Running   0     22s
$ ./ask.sh web page cart.orders
I'm orders/cart
~~~

Nobody has a page called `/healthz`. The new Pod never gets well. But look at what *hasn't* happened: the old Pod is still there and answers, because of `maxUnavailable: 0`. And the 28 others haven't noticed anything. With one template for all and no rings, that would've been your worst Tuesday of the year.

Repair the road, try it again, and then it's for everybody:

~~~bash
sed -i 's|path: /healthz|path: {{.Health}}|' templates/v2/app.yaml
bin/ship render
./up.sh
echo '{"now": "v2", "next": "v2", "try": []}' > rings.json
bin/ship render
./up.sh
~~~

~~~text
$ sed -i 's|path: /healthz|path: {{.Health}}|' templates/v2/app.yaml
$ bin/ship render
30 apps, 60 files
$ ./up.sh
2 teams are well after 2 s
28 teams are well after 24 s
$ echo '{"now": "v2", "next": "v2", "try": []}' > rings.json
$ bin/ship render
30 apps, 60 files
$ ./up.sh
30 teams are well after 30 s
~~~

30 teams have got a better way to end, and none of them had to do anything. *That's* what the road is for. How would you have done it with 30 copies?

### Step 7. Somebody has to leave the road

Zoe's team has a printer, and its driver needs a second program in the same Pod. Your four lines can't say that. You could add a fifth one, and next month a sixth. After two years, your four lines would be Kubernetes again, only worse. So there's an exit:

<!-- file: apps/orders/print.json -->
~~~json
{"on_call": "zoe", "own": "print.yaml", "why": "The printer's driver needs a second container in the Pod", "until": "2031-06-30"}
~~~

<!-- file: apps/orders/print.yaml -->
~~~yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: print
  namespace: orders
  labels: {app: print, ship/on-call: zoe}
spec:
  selector: {matchLabels: {app: print}}
  template:
    metadata: {labels: {app: print}}
    spec:
      securityContext: {runAsNonRoot: true, runAsUser: 10001, seccompProfile: {type: RuntimeDefault}}
      containers:
        - name: print
          image: app:1
          env: [{name: NAME, value: orders/print}]
          resources: {limits: {memory: 32Mi}}
          securityContext: {allowPrivilegeEscalation: false, capabilities: {drop: [ALL]}}
        - name: driver
          image: app:1
          command: [/app, driver]
          resources: {limits: {memory: 32Mi}}
          securityContext: {allowPrivilegeEscalation: false, capabilities: {drop: [ALL]}}
~~~

~~~bash
bin/ship render && ./up.sh
kubectl -n orders get deployments
bin/ship off-road
bin/ship -today 2031-07-01 render || true
~~~

~~~text
$ bin/ship render && ./up.sh
31 apps, 60 files
30 teams are well after 23 s
$ kubectl -n orders get deployments
NAME    READY   UP-TO-DATE   AVAILABLE   AGE
cart    1/1     1            1           2m20s
print   1/1     1            1           23s
$ bin/ship off-road
orders/print until 2031-06-30: The printer's driver needs a second container in the Pod
$ bin/ship -today 2031-07-01 render || true
apps/orders/print.json: you wanted to be back on the road by 2031-06-30. Come back, or tell us a new day
~~~

(The day is so far away only because we don't know when you'll read this. A real one is a few months away.)

The list of those who are off the road is worth more to you than any survey. If three teams are there for the same reason, then the road is too narrow.

And what if somebody in Zoe's team writes something else into this file?

~~~bash
cp apps/orders/print.yaml print.good
cat >> apps/orders/print.yaml <<'YAML'
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata: {name: everything-for-orders}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: cluster-admin}
subjects: [{apiGroup: rbac.authorization.k8s.io, kind: Group, name: team-orders}]
YAML
bin/ship render && ./up.sh || true
mv print.good apps/orders/print.yaml
~~~

~~~text
$ cp apps/orders/print.yaml print.good
$ cat >> apps/orders/print.yaml <<'YAML'
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata: {name: everything-for-orders}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: cluster-admin}
subjects: [{apiGroup: rbac.authorization.k8s.io, kind: Group, name: team-orders}]
YAML
$ bin/ship render && ./up.sh || true
31 apps, 60 files
Error from server (Forbidden): clusterrolebindings.rbac.authorization.k8s.io "everything-for-orders" is forbidden: User "ship" cannot patch resource "clusterrolebindings" in API group "rbac.authorization.k8s.io" at the cluster scope
$ mv print.good apps/orders/print.yaml
~~~

That's why `up.sh` puts on Zoe's hat before it touches her file. Many homemade platforms don't, and then everybody who can open a pull request is an administrator.

### Step 8. Tidy up

~~~bash
kind delete cluster --name teams
docker image rm -f app:1 > /dev/null
~~~

## Is it any good?

Not because you like it. Ask it four questions, and write the answers down today, so that you can compare them in half a year:

- **How long from the idea to the first answer?** Here, it was a few seconds, plus the review. In a real company, count from the first message to you.
- **How many questions do you still get?** Each question is a hole in the road or in a message.
- **How many teams are off the road, and why?**
- **How many use it who don't have to?**

## Check it

1. Zoe wants an environment variable for her app. Will you add a field? What would you want to know first?
2. Why does the cluster check the memory limit again, although the template always sets one?
3. The template v2 was wrong, and the first ring noticed it. Which mistakes would the first ring *not* notice?
4. A team has left the company, and you delete its directory. What does `up.sh` do with its namespace?

<details><summary>Answers</summary>

1. Who else needs that, and for what? If it's a password, then an environment variable is the wrong way. If ten teams need settings, add one field for all of them. If it's one team, there's the exit.
2. Because the template is the road, and not everybody is on it. Off the road, in a script or with Helm, only the cluster is there to ask.
3. All that doesn't show in the first seconds, or not with these two teams: a slow leak, something that only breaks under load or in a large app. Choose teams that are different from each other, wait longer than you'd like to, and look at their errors as in [lesson 05](../lessons/05-roll-out-a-canary-with-helm.md).
4. Nothing. It only brings things, and never takes them away. The follower from [the other lesson](let-the-cluster-follow-git.md) would notice what has gone from Git, but it doesn't have the right to delete namespaces, and I'd leave it like that. To delete a team's data should take a person.

</details>

**Go on with it.** Put `out/` into the repository that your follower follows. Then a pull request with four lines is everything that a team ever has to do. Who has to agree to which file? (`CODEOWNERS` can say that.) Or give each app a budget and an alert from [lesson 08](../lessons/08-alert-on-budget-burn.md), without asking the team for anything but a number.

**Explain it:** To a team that has its own YAML and is happy with it: what they'd get on the road, what they'd lose, and what they have to do in any case.

**Read.** The Kubernetes page about [validating admission policies](https://kubernetes.io/docs/reference/access-authn-authz/validating-admission-policy/), and what the CNCF says a [platform](https://tag-app-delivery.cncf.io/whitepapers/platforms/) is. Then solve [an internal developer platform](../../../../system-design/platform/README.md#1-an-internal-developer-platform) for 200 teams, on paper.
