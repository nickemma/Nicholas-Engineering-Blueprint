# Let the cluster follow Git

> About 6 hours · Optional, for platform and reliability work · Builds on [Enforce the deployment boundary](../lessons/10-enforce-the-deployment-boundary.md) · Runs on your machine. Only the steps without a cluster are checked in our CI

## The problem

It's Friday evening, and the shop is slow. Somebody types `kubectl scale`, and it's fast again. Nobody writes it down. On Tuesday, a normal release sets the number back, and the shop is slow. Who changed what, and why? The cluster doesn't know.

There's a second problem, and it's a quieter one. Your releases come from CI. So CI has a key to the cluster, and it's a big one. Whoever gets into CI has your cluster, too.

## The mental model

- **Git says how it should be. The cluster is how it is.** A small program inside the cluster compares the two, again and again, and repairs the difference. You know this loop: it's the reconciler from Core 01.
- **It fetches. Nobody sends.** The cluster needs no open door, and CI needs no key to it. CI only writes a commit.
- **A release is a commit, and so is the way back.** `git revert` is your rollback, and `git log` is the diary.
- **Then whoever writes to Git, writes to production.** Git was a place for code. Now it's a door, and it needs a lock.

People call this **GitOps**. The two well-known programs for it are Flux and Argo CD. You'll write a small one first, and then you know what to ask of the big ones.

## The pattern

Fetch. Check who has written it. Ask the cluster whether it'd take all of it. Then apply it, clean up what has gone from Git, and tell people what happened. If one of these steps fails, the last good state stays, and it's still looked after.

## Build it

You need `kind`, Docker, Go and `kubectl`, as in the lessons before.

~~~bash
mkdir ~/follow-lab && cd ~/follow-lab
~~~

### Step 1. A cluster, and a Git server next to it

<!-- file: go.mod -->
~~~text
module lab

go 1.27
~~~

The shop has one page:

<!-- file: shop/main.go -->
~~~go
// A shop with one page, which says what it has been told to say.
package main

import (
	"fmt"
	"log"
	"net/http"
	"os"
)

func main() {
	http.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) { fmt.Fprintln(w, os.Getenv("GREETING")) })
	log.Fatal(http.ListenAndServe(":8080", nil))
}
~~~

And here's a Git server. Git has the difficult part already, and it only needs somebody who puts a web server in front:

<!-- file: server/main.go -->
~~~go
// A Git server: Git's own program, behind a web server. It only gives, and it takes nothing.
package main

import (
	"log"
	"net/http"
	"net/http/cgi"
)

func main() {
	git := &cgi.Handler{Path: "/usr/libexec/git-core/git-http-backend", Env: []string{"GIT_PROJECT_ROOT=/repos", "GIT_HTTP_EXPORT_ALL=1"}}
	log.Fatal(http.ListenAndServe(":8080", git))
}
~~~

<!-- file: Dockerfile -->
~~~dockerfile
FROM alpine:3.23
RUN apk add --no-cache git git-daemon openssh-keygen kubectl
RUN adduser -D -u 10001 follow # ssh-keygen wants a user that has a name
COPY bin/ /bin/
~~~

<!-- file: lab.sh -->
~~~bash
#!/usr/bin/env bash
# lab.sh: a cluster, a Git server next to it, and an empty repository.
set -euo pipefail
kind create cluster --name follow --wait 90s --kubeconfig kubeconfig
mkdir -p bin repos
CGO_ENABLED=0 go build -o bin/ ./server ./shop
docker build --quiet --tag follow-git . > /dev/null
printf 'FROM scratch\nCOPY bin/shop /shop\nENTRYPOINT ["/shop"]\n' | docker build --quiet --tag shop:1 -f - . > /dev/null
kind load docker-image --name follow shop:1
kubectl --kubeconfig kubeconfig create namespace shop
kubectl --kubeconfig kubeconfig create namespace follow
# The server can read the repository, but it can't change it. It isn't in the cluster, just as yours won't be.
git init --quiet --bare --initial-branch=main repos/shop.git
docker run -d --name follow-git --network kind --user "$(id -u):$(id -g)" -v "$PWD/repos:/repos:ro" follow-git server > /dev/null
~~~

~~~bash
chmod +x lab.sh
./lab.sh 2>&1 | grep -E "✓|created"
export KUBECONFIG=$PWD/kubeconfig
~~~

~~~text
$ chmod +x lab.sh
$ ./lab.sh 2>&1 | grep -E "✓|created"
 ✓ Ensuring node image (kindest/node:v1.37.0) 🖼️
 ✓ Preparing nodes 📦
 ✓ Writing configuration 📜
 ✓ Starting control-plane 🕹️
 ✓ Installing CNI 🔌
 ✓ Installing StorageClass 💾
 ✓ Waiting ≤ 1m30s for control-plane = Ready ⏳
namespace/shop created
namespace/follow created
$ export KUBECONFIG=$PWD/kubeconfig
~~~

If you open a new terminal later, `export` that again.

### Step 2. A shop in Git

Ada works here. She signs her commits. You've signed images in lesson 06, and a commit is no different: whoever changes a letter in it breaks the signature. An SSH key is enough for that:

~~~bash
mkdir keys cluster
ssh-keygen -q -t ed25519 -N '' -C ada -f keys/ada
echo "ada@example.com $(cat keys/ada.pub)" > keys/allowed
git clone -q repos/shop.git ada 2> /dev/null
git -C ada config user.name Ada
git -C ada config user.email ada@example.com
git -C ada config gpg.format ssh
git -C ada config user.signingkey "$PWD/keys/ada"
git -C ada config commit.gpgsign true
~~~

This is how she wants her shop to be:

<!-- file: ada/prod/shop.yaml -->
~~~yaml
apiVersion: apps/v1
kind: Deployment
metadata: {name: shop}
spec:
  replicas: 2
  selector: {matchLabels: {app: shop}}
  template:
    metadata: {labels: {app: shop}}
    spec:
      automountServiceAccountToken: false
      securityContext: {runAsNonRoot: true, runAsUser: 10001, seccompProfile: {type: RuntimeDefault}}
      containers:
        - name: shop
          image: shop:1
          env: [{name: GREETING, value: good morning}]
          readinessProbe: {httpGet: {path: /, port: 8080}, periodSeconds: 1}
          securityContext: {allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: {drop: [ALL]}}
~~~

<!-- file: ada/prod/service.yaml -->
~~~yaml
apiVersion: v1
kind: Service
metadata: {name: shop}
spec:
  selector: {app: shop}
  ports: [{port: 80, targetPort: 8080}]
~~~

~~~bash
git -C ada add .
git -C ada commit -qm "Open the shop"
git -C ada push -q origin HEAD:main
~~~

Nothing happens. A repository is only a wish so far. Somebody has to read it.

### Step 3. What comes, and what goes

First the part that thinks, without a cluster. Two things are in it. Everything that comes from Git gets a mark. And what has the mark, but isn't in Git any more, has to go:

<!-- file: follow/plan.go -->
~~~go
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"slices"
	"strings"
)

// mark is on everything that comes from Git. What doesn't have it belongs to somebody else, and we leave it alone.
const mark = "follow/from-git"

type object map[string]any

func (o object) meta() map[string]any {
	m, ok := o["metadata"].(map[string]any)
	if !ok {
		m = map[string]any{}
		o["metadata"] = m
	}
	return m
}

// name is what kubectl calls it: Deployment/shop.
func (o object) name() string { return fmt.Sprintf("%v/%v", o["kind"], o.meta()["name"]) }

// read takes what kubectl prints, one object after the other, and marks each of them as ours.
func read(objects []byte) ([]object, error) {
	var all []object
	for in := json.NewDecoder(bytes.NewReader(objects)); ; {
		var o object
		if err := in.Decode(&o); err == io.EOF {
			return all, nil
		} else if err != nil {
			return nil, err
		}
		m := o.meta()
		labels, _ := m["labels"].(map[string]any)
		if labels == nil {
			labels = map[string]any{}
		}
		labels[mark] = "yes"
		m["labels"] = labels
		all = append(all, o)
	}
}

// leftover says what has left Git and has to go. If more than half of all would, then it's rather a mistake than a wish.
func leftover(wanted []object, there []string) ([]string, error) {
	var gone []string
	for _, name := range there {
		if !slices.ContainsFunc(wanted, func(o object) bool { return o.name() == name }) {
			gone = append(gone, name)
		}
	}
	if len(gone)*2 > len(there) {
		return nil, fmt.Errorf("this would delete %d of %d things: %s. Do it in smaller steps, or by hand", len(gone), len(there), strings.Join(gone, ", "))
	}
	return gone, nil
}
~~~

Look at the end of `leftover`. Imagine that somebody types the wrong path, and the directory is empty. A program that does what it's told would now delete the whole shop. This one asks whether you're sure.

<!-- file: follow/plan_test.go -->
~~~go
package main

import (
	"strings"
	"testing"
)

func TestRead(t *testing.T) {
	two := `{"kind": "Service", "metadata": {"name": "shop"}}
{"kind": "ConfigMap", "metadata": {"name": "hours", "labels": {"season": "winter"}}}`
	all, err := read([]byte(two))
	if err != nil || len(all) != 2 || all[0].name() != "Service/shop" || all[1].name() != "ConfigMap/hours" {
		t.Fatalf("%v, %v", all, err)
	}
	for _, o := range all {
		if labels := o.meta()["labels"].(map[string]any); labels[mark] != "yes" {
			t.Errorf("%s has no mark, so nobody would ever delete it", o.name())
		}
	}
	if all[1].meta()["labels"].(map[string]any)["season"] != "winter" {
		t.Error("a label of theirs is gone")
	}
	if _, err := read([]byte(two[:40])); err == nil {
		t.Error("half an object is no object")
	}
}

func TestLeftover(t *testing.T) {
	wanted := []object{{"kind": "Deployment", "metadata": map[string]any{"name": "shop"}}}
	for _, c := range []struct{ there, gone, problem string }{
		{"", "", ""},
		{"Deployment/shop", "", ""},
		{"Deployment/shop Service/shop", "Service/shop", ""},
		{"Deployment/shop Service/shop ConfigMap/hours", "", "2 of 3"},
		{"Service/old", "", "1 of 1"}, // a wrong path would look like that
	} {
		gone, err := leftover(wanted, strings.Fields(c.there))
		if strings.Join(gone, " ") != c.gone || (err == nil) != (c.problem == "") || err != nil && !strings.Contains(err.Error(), c.problem) {
			t.Errorf("%q: %q, %v", c.there, gone, err)
		}
	}
}
~~~

<!-- run: go vet ./... && go test ./follow -->

~~~bash
go vet ./... && go test ./follow
~~~

~~~text
$ go vet ./... && go test ./follow
ok  	lab/follow	(cached)
~~~

### Step 4. The follower

<!-- file: follow/main.go -->
~~~go
// follow makes a namespace look like a directory in Git, again and again.
// It runs inside the cluster and fetches. Nobody outside needs a key to the cluster.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"os/exec"
	"regexp"
	"strings"
	"time"
)

const (
	copyOfRepo = "/work/repo"
	home       = "follow" // our own namespace, where no commit can write
)

// kinds are the only things that a commit can create, change or delete.
const kinds = "deployments.apps,services,configmaps"

// run gives a program some time. When it's over, it's over: a server that doesn't answer mustn't stop everything else.
func run(patience time.Duration, input []byte, name string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), patience)
	defer cancel()
	command := exec.CommandContext(ctx, name, args...)
	command.WaitDelay = time.Second // its children may live longer, and hold our pipes
	var out, complaints bytes.Buffer
	command.Stdin, command.Stdout, command.Stderr = bytes.NewReader(input), &out, &complaints
	err := command.Run()
	if ctx.Err() != nil {
		err = fmt.Errorf("no answer from %s in %v", name, patience)
	}
	if said := strings.Join(strings.Fields(complaints.String()), " "); err != nil && said != "" {
		err = fmt.Errorf("%w: %s", err, said)
	}
	return strings.TrimSpace(out.String()), err
}

func git(args ...string) (string, error) {
	return run(3*time.Second, nil, "git", append([]string{"-C", copyOfRepo}, args...)...)
}

func kubectl(namespace string, input []byte, args ...string) (string, error) {
	return run(20*time.Second, input, "kubectl", append([]string{"-n", namespace}, args...)...)
}

// next fetches, and gives the commit that should be running. last is the one that we had before.
func next(last string) (string, error) {
	if _, err := git("fetch", "--quiet", "origin", "main"); err != nil {
		return "", fmt.Errorf("can't fetch: %w", err)
	}
	commit, err := git("rev-parse", "FETCH_HEAD")
	if err != nil || commit == last {
		return commit, err
	}
	news := []string{commit}
	if last != "" {
		// Somebody could offer us an old commit with a good signature, from the time when there was still a hole.
		if _, err := git("merge-base", "--is-ancestor", last, commit); err != nil {
			return "", fmt.Errorf("%.7s doesn't come after %.7s, so I stay where I am", commit, last)
		}
		all, err := git("rev-list", last+".."+commit)
		if err != nil {
			return "", err
		}
		news = strings.Fields(all)
	}
	// Each new one, and not only the last: an honest commit on top doesn't make the one under it honest.
	for _, c := range news {
		if _, err := git("verify-commit", c); err != nil {
			who, _ := git("log", "-1", "--format=%an: %s", c)
			return "", fmt.Errorf("%.7s (%s) has no good signature: %w", c, who, err)
		}
	}
	return commit, nil
}

var differs = regexp.MustCompile(`\.([A-Z]\w+)\.[^.]+\.(\S+) and .* differ`)

// apply makes the namespace look like the commit: all of it, or nothing. It gives the names of what it had to change.
func apply(commit, path, namespace string) ([]string, error) {
	if _, err := git("checkout", "--quiet", "--force", commit); err != nil {
		return nil, err
	}
	objects, err := kubectl(namespace, nil, "create", "--dry-run=client", "--validate=false", "-o", "json", "-R", "-f", copyOfRepo+"/"+path)
	if err != nil {
		return nil, err
	}
	wanted, err := read([]byte(objects))
	if err != nil {
		return nil, err
	}
	names, err := kubectl(namespace, nil, "get", kinds, "-l", mark, "-o", `jsonpath={range .items[*]}{.kind}/{.metadata.name}{"\n"}{end}`)
	if err != nil {
		return nil, err
	}
	gone, err := leftover(wanted, strings.Fields(names))
	if err != nil {
		return nil, err
	}
	all, err := json.Marshal(object{"apiVersion": "v1", "kind": "List", "items": wanted})
	if err != nil {
		return nil, err
	}
	// First ask the cluster what would change. If it wouldn't take one of them, we hear it now, and nothing has happened yet.
	how := []string{"--server-side", "--force-conflicts", "--field-manager=follow", "-f", "-"}
	list, err := kubectl(namespace, all, append([]string{"diff"}, how...)...)
	var exit *exec.ExitError
	if errors.As(err, &exit) && exit.ExitCode() == 1 { // 1 means that something is different, and more than 1 that something is wrong
		_, err = kubectl(namespace, all, append([]string{"apply"}, how...)...)
	}
	if err != nil {
		return nil, err
	}
	var changed []string
	for _, m := range differs.FindAllStringSubmatch(list, -1) {
		changed = append(changed, m[1]+"/"+m[2])
	}
	for _, name := range gone {
		if _, err := kubectl(namespace, nil, "delete", name); err != nil {
			return changed, err
		}
		changed = append(changed, name+" (deleted)")
	}
	return changed, nil
}

func main() {
	repo := flag.String("repo", "", "where to fetch from")
	path := flag.String("path", "", "which directory of it")
	namespace := flag.String("namespace", "", "which namespace should look like it")
	every := flag.Duration("every", 5*time.Second, "how often")
	flag.Parse()
	if _, err := run(20*time.Second, nil, "git", "clone", "--quiet", "--no-checkout", *repo, copyOfRepo); err != nil {
		log.Fatal(err)
	}
	git("config", "gpg.format", "ssh")
	git("config", "gpg.ssh.allowedSignersFile", "/signers/allowed")

	// What we had before the last start is in the cluster, or else a new start would forget that it can't go back.
	last, err := kubectl(home, nil, "get", "configmap", "state", "-o", "jsonpath={.data.commit}")
	if err != nil {
		log.Fatal(err)
	}
	for said := "?"; ; time.Sleep(*every) {
		commit, problem := next(last)
		if problem != nil {
			commit = last // the old one is still good, and still has to be true
		}
		if commit != "" {
			changed, err := apply(commit, *path, *namespace)
			if err != nil {
				problem = errors.Join(problem, fmt.Errorf("%.7s: %w", commit, err))
				if last != "" && commit != last { // a commit that can't be done mustn't keep us from looking after the last good one
					apply(last, *path, *namespace)
				}
			}
			if len(changed) > 0 {
				why := "from Git"
				if commit == last {
					why = "somebody had changed it by hand"
				}
				log.Printf("%.7s  %s: %s", commit, why, strings.Join(changed, ", "))
			}
			if err == nil {
				last = commit
			}
		}
		state := "ok"
		if problem != nil {
			state = problem.Error()
		}
		if last+state != said {
			log.Printf("%.7s  %s", last, state)
			remember(last, state)
			said = last + state
		}
	}
}

// remember leaves a note in the cluster, for people and for our next start.
func remember(commit, state string) {
	note, _ := json.Marshal(object{"apiVersion": "v1", "kind": "ConfigMap", "metadata": object{"name": "state"}, "data": object{"commit": commit, "state": state}})
	if _, err := kubectl(home, note, "apply", "--server-side", "--field-manager=follow", "-f", "-"); err != nil {
		log.Print(err)
	}
}
~~~

Four places are worth a second look:

- **`next` checks every new commit, and not only the last one.** And it wants the new one to come *after* the old one. In step 8, you'll see why.
- **`diff` before `apply`.** It sends all of it to the cluster and asks what would change. If the cluster wouldn't take one of the files, then we hear it before anything has happened. It also tells us the names of what somebody has changed by hand.
- **`--force-conflicts`.** Since server-side apply, the cluster knows for each field who has set it. We say: what's in Git is ours, whoever touched it last. What *isn't* in Git, we leave alone. If your scaler from lesson 09 sets the replicas, then take `replicas` out of the file, or else the two will fight forever.
- **`run` has an end for everything.** Our first version didn't. When the Git server was gone, `git fetch` hung, and as long as it hung, nobody repaired what had been changed by hand. One slow neighbour had switched off the whole guard.

### Step 5. What may it do?

It has a key to the cluster now, so give it a small one:

<!-- file: cluster/follow.yaml -->
~~~yaml
apiVersion: v1
kind: ServiceAccount
metadata: {name: follow, namespace: follow}
---
# What a commit can do at most: no secrets, no rights, no other namespace.
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: {name: follow, namespace: shop}
rules:
  - {apiGroups: [apps], resources: [deployments], verbs: [get, list, create, patch, delete]}
  - {apiGroups: [""], resources: [services, configmaps], verbs: [get, list, create, patch, delete]}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: {name: follow, namespace: shop}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: Role, name: follow}
subjects: [{kind: ServiceAccount, name: follow, namespace: follow}]
---
# Its memory. It may change this one thing in its own namespace, and not the list of people whom it trusts.
apiVersion: v1
kind: ConfigMap
metadata: {name: state, namespace: follow}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: {name: state, namespace: follow}
rules:
  - {apiGroups: [""], resources: [configmaps], resourceNames: [state], verbs: [get, patch]}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: {name: state, namespace: follow}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: Role, name: state}
subjects: [{kind: ServiceAccount, name: follow, namespace: follow}]
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: follow, namespace: follow}
spec:
  strategy: {type: Recreate} # never two at once
  selector: {matchLabels: {app: follow}}
  template:
    metadata: {labels: {app: follow}}
    spec:
      serviceAccountName: follow
      securityContext: {runAsNonRoot: true, runAsUser: 10001, seccompProfile: {type: RuntimeDefault}}
      containers:
        - name: follow
          image: follow:1
          command: [follow, -repo=http://follow-git:8080/shop.git, -path=prod, -namespace=shop]
          env: [{name: HOME, value: /work}, {name: KUBECTL_EXTERNAL_DIFF, value: diff -rqN}]
          securityContext: {allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: {drop: [ALL]}}
          volumeMounts: [{name: work, mountPath: /work}, {name: tmp, mountPath: /tmp}, {name: signers, mountPath: /signers}]
      volumes: [{name: work, emptyDir: {}}, {name: tmp, emptyDir: {}}, {name: signers, configMap: {name: signers}}]
~~~

It can't read a Secret, so a commit can't either. And the list of people whom it trusts isn't in the repository. If it were, then whoever can write there could put themselves on it.

<!-- file: ship.sh -->
~~~bash
#!/usr/bin/env bash
# ship.sh NUMBER: puts the follower into the cluster. With each change, give it a new number.
set -euo pipefail
CGO_ENABLED=0 go build -o bin/ ./follow
docker build --quiet --tag "follow:$1" . > /dev/null
kind load docker-image --name follow "follow:$1" 2> /dev/null
sed "s/follow:1/follow:$1/" cluster/follow.yaml | kubectl apply -f -
kubectl -n follow rollout status deployment/follow --timeout=90s | tail -1
~~~

<!-- file: say.sh -->
~~~bash
#!/usr/bin/env bash
# say.sh: what the follower says, and what the shop says.
kubectl -n follow get configmap state -o jsonpath='{.data.commit}{"  "}{.data.state}{"\n"}' | sed -E 's/^([0-9a-f]{7})[0-9a-f]*/\1/'
kubectl get --raw /api/v1/namespaces/shop/services/shop:80/proxy/
~~~

<!-- file: there.sh -->
~~~bash
#!/usr/bin/env bash
# there.sh: waits until the newest commit is in the cluster and the shop has it, and says how long that took.
set -euo pipefail
start=$(date +%s%N)
commit=$(git -C repos/shop.git rev-parse main)
for _ in $(seq 150); do
    if [[ $(kubectl -n follow get configmap state -o jsonpath='{.data.commit}') == "$commit" ]]; then
        kubectl -n shop rollout status deployment/shop --timeout=60s > /dev/null
        echo "${commit:0:7} is there after $((($(date +%s%N) - start) / 1000000)) ms"
        exit
    fi
    sleep 0.2
done
echo "${commit:0:7} isn't there after 30 s" >&2
exit 1
~~~

~~~bash
chmod +x *.sh
kubectl -n follow create configmap signers --from-file=allowed=keys/allowed
./ship.sh 1
./there.sh
./say.sh
~~~

~~~text
$ chmod +x *.sh
$ kubectl -n follow create configmap signers --from-file=allowed=keys/allowed
configmap/signers created
$ ./ship.sh 1
serviceaccount/follow created
role.rbac.authorization.k8s.io/follow created
rolebinding.rbac.authorization.k8s.io/follow created
configmap/state created
role.rbac.authorization.k8s.io/state created
rolebinding.rbac.authorization.k8s.io/state created
deployment.apps/follow created
deployment "follow" successfully rolled out
$ ./there.sh
3e9e77d is there after 1932 ms
$ ./say.sh
3e9e77d  ok
good morning
~~~

The shop is open, and you haven't told the cluster anything about it.

### Step 6. A release, a rollback, and Friday evening

~~~bash
sed -i 's/good morning/good evening/' ada/prod/shop.yaml
git -C ada commit -qam "Say good evening" && git -C ada push -q origin HEAD:main && ./there.sh
./say.sh
git -C ada revert --no-edit HEAD > /dev/null && git -C ada push -q origin HEAD:main && ./there.sh
./say.sh
~~~

~~~text
$ sed -i 's/good morning/good evening/' ada/prod/shop.yaml
$ git -C ada commit -qam "Say good evening" && git -C ada push -q origin HEAD:main && ./there.sh
40a315f is there after 6202 ms
$ ./say.sh
40a315f  ok
good evening
$ git -C ada revert --no-edit HEAD > /dev/null && git -C ada push -q origin HEAD:main && ./there.sh
19e7e7b is there after 5152 ms
$ ./say.sh
19e7e7b  ok
good morning
~~~

Most of that time is waiting: up to 5 s until the follower looks again, and then the Pods. And now Friday evening:

~~~bash
kubectl -n shop scale deployment shop --replicas=5
kubectl -n shop delete service shop
sleep 9
kubectl -n shop get deployment,service --no-headers
kubectl -n follow logs deployment/follow | tail -3
~~~

~~~text
$ kubectl -n shop scale deployment shop --replicas=5
deployment.apps/shop scaled
$ kubectl -n shop delete service shop
service "shop" deleted from shop namespace
$ sleep 9
$ kubectl -n shop get deployment,service --no-headers
deployment.apps/shop   2/2   2     2     23s
service/shop   ClusterIP   10.96.69.214   <none>   80/TCP   6s
$ kubectl -n follow logs deployment/follow | tail -3
2026/12/29 12:00:17 19e7e7b  from Git: Deployment/shop
2026/12/29 12:00:17 19e7e7b  ok
2026/12/29 12:00:22 19e7e7b  somebody had changed it by hand: Deployment/shop, Service/shop
~~~

Both are back, and it says what somebody has touched. Tell that to people before you switch it on! For them, it looks as if the cluster doesn't listen to them any more. And decide now what they do at night when it's burning: a commit takes seconds, but only if the review doesn't take until Monday. If they have to stop the follower, it's `kubectl -n follow scale deployment follow --replicas=0`. That's allowed, and somebody has to hear of it.

### Step 7. Bad days

A commit with two changes, and one of them is nonsense:

~~~bash
sed -i 's/good morning/good night/' ada/prod/shop.yaml
sed -i 's/port: 80,/port: eighty,/' ada/prod/service.yaml
git -C ada commit -qam "Two changes, and one of them is wrong" && git -C ada push -q origin HEAD:main
sleep 9; ./say.sh
git -C ada revert --no-edit HEAD > /dev/null && git -C ada push -q origin HEAD:main && ./there.sh
~~~

~~~text
$ sed -i 's/good morning/good night/' ada/prod/shop.yaml
$ sed -i 's/port: 80,/port: eighty,/' ada/prod/service.yaml
$ git -C ada commit -qam "Two changes, and one of them is wrong" && git -C ada push -q origin HEAD:main
$ sleep 9; ./say.sh
19e7e7b  08cf04c: exit status 2: Error from server: failed to create typed patch object (shop/shop; /v1, Kind=Service): .spec.ports[port="eighty",protocol="TCP"].port: expected numeric (int or float), got string
good morning
$ git -C ada revert --no-edit HEAD > /dev/null && git -C ada push -q origin HEAD:main && ./there.sh
3d76f08 is there after 2033 ms
~~~

The good half hasn't been done, either. Half a release is a state that nobody has ever tested.

Somebody tidies up:

~~~bash
git -C ada rm -qr prod && git -C ada commit -qm "Tidy up"
mkdir -p ada/prod && printf 'apiVersion: v1\nkind: ConfigMap\nmetadata: {name: hours}\ndata: {open: "9"}\n' > ada/prod/hours.yaml
git -C ada add . && git -C ada commit -qm "Only the hours" && git -C ada push -q origin HEAD:main
sleep 9; ./say.sh
git -C ada revert --no-edit HEAD HEAD~1 > /dev/null && git -C ada push -q origin HEAD:main && ./there.sh
~~~

~~~text
$ git -C ada rm -qr prod && git -C ada commit -qm "Tidy up"
$ mkdir -p ada/prod && printf 'apiVersion: v1\nkind: ConfigMap\nmetadata: {name: hours}\ndata: {open: "9"}\n' > ada/prod/hours.yaml
$ git -C ada add . && git -C ada commit -qm "Only the hours" && git -C ada push -q origin HEAD:main
$ sleep 9; ./say.sh
3d76f08  b199995: this would delete 2 of 2 things: Deployment/shop, Service/shop. Do it in smaller steps, or by hand
good morning
$ git -C ada revert --no-edit HEAD HEAD~1 > /dev/null && git -C ada push -q origin HEAD:main && ./there.sh
b414256 is there after 1686 ms
~~~

Somebody wants a password in Git:

~~~bash
printf 'apiVersion: v1\nkind: Secret\nmetadata: {name: password}\nstringData: {password: not-a-real-one}\n' > ada/prod/password.yaml
git -C ada add . && git -C ada commit -qm "The password" && git -C ada push -q origin HEAD:main
sleep 9; ./say.sh
git -C ada revert --no-edit HEAD > /dev/null && git -C ada push -q origin HEAD:main && ./there.sh
~~~

~~~text
$ printf 'apiVersion: v1\nkind: Secret\nmetadata: {name: password}\nstringData: {password: not-a-real-one}\n' > ada/prod/password.yaml
$ git -C ada add . && git -C ada commit -qm "The password" && git -C ada push -q origin HEAD:main
$ sleep 9; ./say.sh
b414256  f535966: exit status 2: Error from server (Forbidden): secrets "password" is forbidden: User "system:serviceaccount:follow:follow" cannot get resource "secrets" in API group "" in the namespace "shop"
good morning
$ git -C ada revert --no-edit HEAD > /dev/null && git -C ada push -q origin HEAD:main && ./there.sh
d980339 is there after 2028 ms
~~~

The follower says no, but look at `git log -p`. The password is still there, for everybody who can read the repository, and the revert doesn't help. It'd have to be changed now. For secrets in Git, there's [Sealed Secrets](rotate-a-sealed-secret.md).

And now the Git server dies, on a Friday evening of all days:

~~~bash
docker stop -t 1 follow-git > /dev/null
kubectl -n shop scale deployment shop --replicas=1
sleep 14
./say.sh; kubectl -n shop get deployment --no-headers
docker start follow-git > /dev/null
until ./say.sh | grep "ok"; do sleep 1; done
~~~

~~~text
$ docker stop -t 1 follow-git > /dev/null
$ kubectl -n shop scale deployment shop --replicas=1
deployment.apps/shop scaled
$ sleep 14
$ ./say.sh; kubectl -n shop get deployment --no-headers
d980339  can't fetch: exit status 128: fatal: unable to access 'http://follow-git:8080/shop.git/': Could not resolve host: follow-git (Domain name not found)
good morning
shop   2/2   2     2     73s
$ docker start follow-git > /dev/null
$ until ./say.sh | grep "ok"; do sleep 1; done
d980339  ok
~~~

Without Git, there are no releases. But the last good state is still looked after.

(The last command took up to half a minute, although the server was back at once. The cluster's name server had been told that there's no `follow-git`, and it remembers a "no" for 30 seconds, too.)

### Step 8. Somebody has the Git server

Your cluster believes what's in Git. So who has the Git server, has the cluster? Eve can write to it. She calls herself Ada, because in Git, everybody can do that:

~~~bash
good=$(git -C ada rev-parse HEAD); echo "$good" > good
git clone -q repos/shop.git eve
git -C eve config user.name Ada && git -C eve config user.email ada@example.com
sed -i 's/good morning/buy from Eve/' eve/prod/shop.yaml
git -C eve commit -qam "Small repair" && git -C eve push -q
sleep 9; ./say.sh
~~~

~~~text
$ good=$(git -C ada rev-parse HEAD); echo "$good" > good
$ git clone -q repos/shop.git eve
$ git -C eve config user.name Ada && git -C eve config user.email ada@example.com
$ sed -i 's/good morning/buy from Eve/' eve/prod/shop.yaml
$ git -C eve commit -qam "Small repair" && git -C eve push -q
$ sleep 9; ./say.sh
d980339  e89e523 (Ada: Small repair) has no good signature: exit status 1
good morning
~~~

No signature, no release. But Eve is patient. Ada comes to work on Monday, gets the newest state, as always, and writes something quite harmless. It's signed:

~~~bash
git -C ada pull -q origin main
echo "Our shop" > ada/README.md
git -C ada add . && git -C ada commit -qm "Add a readme" && git -C ada push -q origin HEAD:main
sleep 9; ./say.sh
~~~

~~~text
$ git -C ada pull -q origin main
$ echo "Our shop" > ada/README.md
$ git -C ada add . && git -C ada commit -qm "Add a readme" && git -C ada push -q origin HEAD:main
$ sleep 9; ./say.sh
d980339  e89e523 (Ada: Small repair) has no good signature: exit status 1
good morning
~~~

If the follower only looked at the last commit, Ada's good name would now carry Eve's change into the shop. **A signature says who made this commit. It doesn't say that they've read everything under it.** Keep that in mind for the next step.

One more. Eve can't sign, but she has every commit that Ada has ever signed. Perhaps there's an old one with a hole in it:

~~~bash
git -C repos/shop.git update-ref refs/heads/main "$(git -C ada rev-list HEAD | tail -1)"
sleep 9; ./say.sh
git -C repos/shop.git update-ref refs/heads/main "$(cat good)"
git -C ada reset -q --hard "$(cat good)"
sleep 6; ./say.sh | head -1
~~~

~~~text
$ git -C repos/shop.git update-ref refs/heads/main "$(git -C ada rev-list HEAD | tail -1)"
$ sleep 9; ./say.sh
d980339  3e9e77d doesn't come after d980339, so I stay where I am
good morning
$ git -C repos/shop.git update-ref refs/heads/main "$(cat good)"
$ git -C ada reset -q --hard "$(cat good)"
$ sleep 6; ./say.sh | head -1
d980339  ok
~~~

What's left for her? She can hold everything back, so that a repair never arrives. The follower can't see that. A desk that knows what's newest can, and that's why the [runtime agent](../../../security/07-capstone-runtime-agent/README.md) on the Security track asks for a fresh answer each time.

### Step 9. Next to a real one

Now Flux. It's in many companies, and it can do a lot more than yours. You only need two of its programs, together about 150 MB. If your line is slow, that takes some minutes. The images stay on your machine, so it's only the first time:

~~~bash
for name in source-controller kustomize-controller; do docker pull -q ghcr.io/fluxcd/$name:v1.10.3; done
docker save --platform "linux/$(go env GOARCH)" -o flux.tar ghcr.io/fluxcd/{source,kustomize}-controller:v1.10.3
kind load image-archive --name follow flux.tar
~~~

~~~text
$ for name in source-controller kustomize-controller; do docker pull -q ghcr.io/fluxcd/$name:v1.10.3; done
ghcr.io/fluxcd/source-controller:v1.10.3
ghcr.io/fluxcd/kustomize-controller:v1.10.3
$ docker save --platform "linux/$(go env GOARCH)" -o flux.tar ghcr.io/fluxcd/{source,kustomize}-controller:v1.10.3
$ kind load image-archive --name follow flux.tar
~~~

A third program would carry its reports to people. We leave it out, and so we have to tell the other two that nobody's listening. (We forgot that at first. Each release then took 15 s longer, because it tried five times to report itself.)

~~~bash
curl -sSL https://github.com/fluxcd/flux2/releases/download/v2.10.2/install.yaml | sed 's/--events-addr=.*/--events-addr=/' > flux.yaml
kubectl apply --server-side -f flux.yaml -l 'app.kubernetes.io/component notin (helm-controller, notification-controller, image-reflector-controller, image-automation-controller, source-watcher)' | tail -3
kubectl -n flux-system wait deployment --all --for=condition=Available --timeout=120s
~~~

~~~text
$ curl -sSL https://github.com/fluxcd/flux2/releases/download/v2.10.2/install.yaml | sed 's/--events-addr=.*/--events-addr=/' > flux.yaml
$ kubectl apply --server-side -f flux.yaml -l 'app.kubernetes.io/component notin (helm-controller, notification-controller, image-reflector-controller, image-automation-controller, source-watcher)' | tail -3
networkpolicy.networking.k8s.io/allow-egress serverside-applied
networkpolicy.networking.k8s.io/allow-scraping serverside-applied
networkpolicy.networking.k8s.io/allow-webhooks serverside-applied
$ kubectl -n flux-system wait deployment --all --for=condition=Available --timeout=120s
deployment.apps/kustomize-controller condition met
deployment.apps/source-controller condition met
~~~

It gets a namespace of its own, and the same repository:

<!-- file: cluster/flux.yaml -->
~~~yaml
apiVersion: v1
kind: ServiceAccount
metadata: {name: flux, namespace: shop-flux}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: {name: flux, namespace: shop-flux}
rules:
  - {apiGroups: [apps], resources: [deployments], verbs: [get, list, watch, create, patch, delete]}
  - {apiGroups: [""], resources: [services, configmaps], verbs: [get, list, watch, create, patch, delete]}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: {name: flux, namespace: shop-flux}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: Role, name: flux}
subjects: [{kind: ServiceAccount, name: flux, namespace: shop-flux}]
---
apiVersion: source.toolkit.fluxcd.io/v1
kind: GitRepository
metadata: {name: shop, namespace: shop-flux}
spec:
  url: http://follow-git:8080/shop.git
  ref: {branch: main}
  interval: 5s
  verify: {mode: HEAD, secretRef: {name: signers}}
---
apiVersion: kustomize.toolkit.fluxcd.io/v1
kind: Kustomization
metadata: {name: shop, namespace: shop-flux}
spec:
  sourceRef: {kind: GitRepository, name: shop}
  path: ./prod
  targetNamespace: shop-flux
  serviceAccountName: flux # without this, a commit may do anything in the whole cluster
  prune: true
  interval: 1m
~~~

Look at `serviceAccountName`. Flux itself is allowed to do everything in the cluster. Without that line, a commit is, too.

~~~bash
kubectl create namespace shop-flux
kubectl -n shop-flux create secret generic signers --from-file=ada.sshpub=keys/ada.pub
kubectl apply -f cluster/flux.yaml | tail -2
sleep 40; kubectl -n shop-flux get kustomization,deployment
~~~

~~~text
$ kubectl create namespace shop-flux
namespace/shop-flux created
$ kubectl -n shop-flux create secret generic signers --from-file=ada.sshpub=keys/ada.pub
secret/signers created
$ kubectl apply -f cluster/flux.yaml | tail -2
gitrepository.source.toolkit.fluxcd.io/shop created
kustomization.kustomize.toolkit.fluxcd.io/shop created
$ sleep 40; kubectl -n shop-flux get kustomization,deployment
NAME                                             AGE   READY   STATUS
kustomization.kustomize.toolkit.fluxcd.io/shop   40s   True    Applied revision: main@sha1:d980339a7fdb3c42c0a96ad4720b338d4e372de8

NAME                   READY   UP-TO-DATE   AVAILABLE   AGE
deployment.apps/shop   2/2     2            2           39s
~~~

Now the same things again, for both at once:

<!-- file: both.sh -->
~~~bash
#!/usr/bin/env bash
# both.sh: the same three things for your follower and for Flux.
set -euo pipefail
look() {
    for place in shop shop-flux; do
        says=$(kubectl get --raw "/api/v1/namespaces/$place/services/shop:80/proxy/" 2> /dev/null) || says="nobody answers"
        printf '    %-10s %s\n' "$place" "$says"
    done
}
push() { git -C ada push -q origin HEAD:main; }
# Waits until Flux has the newest commit in the cluster. A look that comes too early would show the state before it.
flux_has_it() {
    local commit start=$SECONDS
    commit=$(git -C repos/shop.git rev-parse main)
    until [[ $(kubectl -n shop-flux get kustomization shop -o jsonpath='{.status.lastAppliedRevision}') == *"$commit" ]]; do
        ((SECONDS - start < 120)) || { echo "    Flux still hasn't got it after two minutes" && return; }
        sleep 1
    done
    echo "    Flux has it after $((SECONDS - start)) s"
    kubectl -n shop-flux rollout status deployment --timeout=30s > /dev/null 2>&1 || true
}

echo "== somebody changes the replicas by hand"
start=$(date +%s)
for place in shop shop-flux; do kubectl -n $place scale deployment shop --replicas=5 > /dev/null; done
for place in shop shop-flux; do
    until [[ $(kubectl -n $place get deployment shop -o jsonpath='{.spec.replicas}') == 2 ]]; do sleep 0.5; done
    echo "    $place: repaired after $(($(date +%s) - start)) s"
done

echo "== a commit by Eve, without a signature"
rm -rf eve && git clone -q repos/shop.git eve
git -C eve config user.name Ada && git -C eve config user.email ada@example.com
sed -i 's/good morning/buy from Eve/' eve/prod/shop.yaml
git -C eve commit -qam "Small repair" && git -C eve push -q
sleep 20 && look
kubectl -n shop-flux get gitrepository shop -o jsonpath='    Flux says: {.status.conditions[?(@.type=="Ready")].message}{"\n"}'

echo "== an honest and signed one on top"
git -C ada pull -q origin main
echo "Our shop" > ada/README.md
git -C ada add . && git -C ada commit -qm "Add a readme" && push
flux_has_it && look

echo "== Ada notices it and takes it back"
git -C ada reset -q --hard "$(cat good)" && git -C ada push -qf origin HEAD:main
flux_has_it && look

echo "== somebody tidies up, and only the hours are left"
git -C ada rm -qr prod && mkdir -p ada/prod
printf 'apiVersion: v1\nkind: ConfigMap\nmetadata: {name: hours}\ndata: {open: "9"}\n' > ada/prod/hours.yaml
git -C ada add . && git -C ada commit -qm "Tidy up" && push
flux_has_it && look
~~~

~~~bash
chmod +x both.sh
./both.sh
~~~

~~~text
$ chmod +x both.sh
$ ./both.sh
== somebody changes the replicas by hand
    shop: repaired after 3 s
    shop-flux: repaired after 21 s
== a commit by Eve, without a signature
    shop       good morning
    shop-flux  good morning
    Flux says: signature verification of commit '5f37e0d7b69a7d5dc8cbdbc5c3ce60c1c1e9236d' failed: unsupported signature type: empty
== an honest and signed one on top
    Flux has it after 9 s
    shop       good morning
    shop-flux  buy from Eve
== Ada notices it and takes it back
    Flux has it after 3 s
    shop       good morning
    shop-flux  good morning
== somebody tidies up, and only the hours are left
    Flux has it after 4 s
    shop       good morning
    shop-flux  nobody answers
~~~

Is Flux worse, then? No. Its manual says what it checks: the commit at the top. Whoever has read that locks the door in another place: the Git server only takes signed commits into `main`, and somebody else has to have read each one. That works, as long as the *server* is honest. And what it deletes, it deletes because you've written `prune: true`.

| | Yours | Flux, set up as above |
|---|---|---|
| Repairs what was changed by hand | after 5 s, as set | after up to `interval`, and the manual's minimum is a minute |
| A commit without a signature | refused | refused |
| The same one, under an honest commit | refused | **applied** |
| Most of it is gone from Git | refused | deleted, with `prune: true` |
| Order of things, waiting until they're healthy, Helm, many clusters, alarms | no | yes |

That table is what you bring to a meeting in which somebody asks "Flux or Argo CD?". It isn't about the names. It's about which questions you've tried.

### Step 10. Tidy up

~~~bash
kind delete cluster --name follow
docker rm -f follow-git > /dev/null
docker image rm -f follow-git shop:1 $(docker images -q follow) > /dev/null
~~~

## Check it

1. CI has no key to the cluster any more. What does it do in a release, and what could somebody still do who has taken over CI?
2. Somebody deletes a file from Git that the follower has applied. How does it know that the thing has to go, and why doesn't it touch what somebody else has made?
3. The follower trusts a list of people. Why isn't this list in the repository, and what do you do when Ada leaves the company?
4. Your shop runs with a scaler that changes `replicas`. What happens if the number is in Git, too?

<details><summary>Answers</summary>

1. CI builds the image and writes its digest into a commit. Whoever has CI can write that commit. If CI may sign, too, then the follower believes it. So let a person sign, or let CI only make a proposal that a person merges.
2. Everything that comes from Git has the mark. It looks for all things with the mark and compares them with the directory. What has no mark was never its own.
3. Whoever could write to the repository could put themselves on it. When Ada leaves, you take her off the list in the cluster. Her old commits are already behind `last`, so nobody checks them again. A cluster that starts from nothing begins at the newest commit, so that one has to be signed by somebody who's still there.
4. They take turns: the scaler sets 4, and the follower sets it back to 2 five seconds later. Take the field out of Git. Each field needs exactly one owner.

</details>

**Go on with it.** Run a second follower for a namespace `test` with the path `test`, and make the promotion from test to production a commit that only copies a digest. Or let the follower send a line to somewhere when it hasn't been able to follow for ten minutes.

**Explain it:** To a colleague who has always used `kubectl apply` from their laptop: what they get, what they lose, and what they do at three in the morning.

**Read.** What Flux checks in a commit, in [its own words](https://fluxcd.io/flux/components/source/gitrepositories/#verification). Then [the four principles of GitOps](https://opengitops.dev/). Which of them does your follower keep?
