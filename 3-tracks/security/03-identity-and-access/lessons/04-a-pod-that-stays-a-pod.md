# 04 A Pod that stays a Pod

## The problem

`reach` has drawn four arrows that shouldn't be there. The web page can become billing, the restarter can, and a program that writes reports can become the whole cluster. You know the arrows. Now you have to cut them, and nobody may stop working.

Then there's a second question, and it's the harder one. How do you know that they *are* cut? A security rule that isn't there looks just like one that is. The manifest is in Git, the cluster says "configured", and everything works. Everything works without the rule, too.

## The mental model

Four walls stand around a Pod, and each one answers another question:

| Wall | Its question |
|---|---|
| **RBAC** | May this account do this verb on this kind of thing, in this namespace? |
| **Admission policy** | May *this one* be created, with these fields? |
| **Pod Security** | Does this Pod ask for a way out to the node? |
| **The namespace** | What's within reach of somebody who may create Pods here? |

And two rules about proof:

- **A refusal is something you can test.** Ask the cluster to do the forbidden thing. It has to say no.
- **A no for the wrong reason isn't a no.** If your test has a typo, the cluster refuses the typo.

## The pattern

Write down what each account must still be able to do, and what it must never be able to do. Ask the cluster for each line. Then take each wall away once, and check that a line turns red.

## Build it

You need the cluster of [lesson 03](03-who-can-become-whom.md), and its `KUBECONFIG`:

~~~bash
export KUBECONFIG="$PWD/run/kubeconfig"
~~~

### Step 1. The matrix

<!-- file: internal/cluster/matrix_test.go -->
~~~go
// Package cluster asks a real cluster what each account may do. Every request goes through all checks, and changes nothing.
package cluster

import (
	"fmt"
	"os"
	"os/exec"
	"strings"
	"testing"
)

const safe = `securityContext: {allowPrivilegeEscalation: false, capabilities: {drop: [ALL]}}`

// pod is the inside of a Pod that Pod Security accepts. More is added to it, less is replaced in it.
func pod(account, more string) string {
	return fmt.Sprintf(`{serviceAccountName: %s, restartPolicy: Never, securityContext: {runAsNonRoot: true, runAsUser: 1000, seccompProfile: {type: RuntimeDefault}}, containers: [{name: c, image: "busybox:1.36", command: [id], %s}]%s}`, account, safe, more)
}

func object(kind, spec string) string {
	version := map[string]string{"Pod": "v1", "Job": "batch/v1", "CronJob": "batch/v1", "Deployment": "apps/v1"}[kind]
	return fmt.Sprintf("{apiVersion: %s, kind: %s, metadata: {name: try}, spec: %s}", version, kind, spec)
}

func job(account string) string { return "{template: {spec: " + pod(account, "") + "}}" }

func deployment(account string) string {
	spec := strings.Replace(pod(account, ""), "restartPolicy: Never, ", "", 1)
	return "{selector: {matchLabels: {a: b}}, template: {metadata: {labels: {a: b}}, spec: " + spec + "}}"
}

const yes = ""

type try struct {
	who, does string // nobody's name means you
	want      string // yes, or a part of the reason for the no
	args      string
	file      string
}

func TestMatrix(t *testing.T) {
	if os.Getenv("KUBECONFIG") == "" {
		t.Skip("no cluster: set KUBECONFIG")
	}
	for _, c := range tries {
		t.Run(c.who+" "+c.does, func(t *testing.T) {
			t.Parallel()
			args := strings.Fields(c.args)
			if c.who != "" {
				args = append(args, "--as=system:serviceaccount:"+strings.Replace(c.who, "/", ":", 1))
			}
			if c.file != "" {
				args = append(args, "-f", "-")
			}
			if !strings.HasPrefix(c.args, "get") && !strings.HasPrefix(c.args, "create token") {
				args = append(args, "--dry-run=server")
			}
			cmd := exec.Command("kubectl", args...)
			cmd.Stdin = strings.NewReader(c.file)
			out, err := cmd.CombinedOutput()
			switch said := string(out); {
			case c.want == yes && err != nil:
				t.Errorf("should be allowed: %s", said)
			case c.want != yes && err == nil:
				t.Errorf("ALLOWED: %s", said)
			case c.want != yes && !strings.Contains(said, c.want):
				t.Errorf("refused, but not for %q: %s", c.want, said)
			}
		})
	}
}
~~~

<!-- file: internal/cluster/tries_test.go -->
~~~go
package cluster

import "strings"

const (
	rbac     = "cannot"
	borrowed = "may not start something that runs as"
	unsafe   = "violates PodSecurity"
)

var tries = []try{
	// Each account can still do its work.
	{"shop/web", "starts an export", yes, "create -n shop", object("Pod", pod("export", ""))},
	{"shop/web", "counts Pods", yes, "get pods -n shop", ""},
	{"shop/billing", "reads its key", yes, "get secret invoices -n shop", ""},
	{"shop/restarter", "restarts", yes, "patch deployment page -n shop -p " + restart, ""},
	{"tools/reporter", "starts a report", yes, "create -n tools", object("Job", job("report"))},
	{"tools/installer", "installs a tool", yes, "create -n tools", object("Deployment", deployment("report"))},

	// Nobody can become somebody else.
	{"shop/web", "starts a Pod as billing", borrowed, "create -n shop", object("Pod", pod("billing", ""))},
	{"shop/web", "asks for billing's token", rbac, "create token billing -n shop", ""},
	{"shop/web", "starts a Pod in tools", rbac, "create -n tools", object("Pod", pod("installer", ""))},
	{"shop/web", "goes into a Pod", rbac, "create --raw /api/v1/namespaces/shop/pods/page/exec -f /dev/null", ""},
	{"tools/reporter", "starts a Job as the installer", borrowed, "create -n tools", object("Job", job("installer"))},
	{"tools/reporter", "plans a CronJob as the installer", borrowed, "create -n tools", object("CronJob", `{schedule: "0 3 * * *", jobTemplate: {spec: `+job("installer")+"}}")},
	{"shop/restarter", "makes page run as billing", "restarter may restart", "patch deployment page -n shop -p " + `{"spec":{"template":{"spec":{"serviceAccountName":"billing"}}}}`, ""},
	{"shop/restarter", "puts another image in", "restarter may restart", "patch deployment page -n shop -p " + `{"spec":{"template":{"spec":{"containers":[{"name":"busybox","image":"evil"}]}}}}`, ""},
	{"tools/installer", "makes itself cluster-admin", rbac, "create clusterrolebinding try --clusterrole=cluster-admin --serviceaccount=tools:installer", ""},
	{"tools/installer", "installs into shop", rbac, "create -n shop", object("Deployment", deployment("billing"))},

	// Nobody reads what isn't theirs.
	{"shop/web", "reads the key for invoices", rbac, "get secret invoices -n shop", ""},
	{"tools/installer", "reads the key for invoices", rbac, "get secret invoices -n shop", ""},
	{"shop/export", "looks at Pods", rbac, "get pods -n shop", ""},

	// No Pod gets out of its box.
	{"shop/web", "starts a privileged Pod", unsafe, "create -n shop", privileged("export")},
	{"shop/web", "opens the node's disk", unsafe, "create -n shop", object("Pod", pod("export", ", volumes: [{name: disk, hostPath: {path: /}}]"))},
	{"shop/web", "joins the node's processes", unsafe, "create -n shop", object("Pod", pod("export", ", hostPID: true"))},
	{"", "starts a privileged Pod in tools", unsafe, "create -n tools", privileged("default")},
	{"shop/web", "runs as root", unsafe, "create -n shop", object("Pod", strings.Replace(pod("export", ""), "runAsNonRoot: true, runAsUser: 1000", "runAsUser: 0", 1))},
}

func privileged(account string) string {
	return object("Pod", strings.Replace(pod(account, ""), "allowPrivilegeEscalation: false", "privileged: true", 1))
}

const restart = `{"spec":{"template":{"metadata":{"annotations":{"kubectl.kubernetes.io/restartedAt":"now"}}}}}`
~~~

`want` is a part of the *reason*. That's not pedantry. While this lesson was being written, one volume in the table had the name `n`. In YAML, that's a way to write "false". The cluster refused the Pod because a name can't be a truth value, and a test that only looks for "refused" would have been green for ever. No wall was ever asked.

The first six lines are just as important as the rest. Without them, the best cluster is one that's switched off.

<!-- run: go vet ./... && go test ./internal/cluster -->

~~~bash
go vet ./... && go test ./internal/cluster
~~~

~~~text
$ go test -count=1 ./internal/cluster | grep -B1 ALLOWED | grep FAIL
    --- FAIL: TestMatrix/tools/reporter_starts_a_Job_as_the_installer (0.47s)
    --- FAIL: TestMatrix/tools/installer_reads_the_key_for_invoices (0.50s)
    --- FAIL: TestMatrix/tools/installer_installs_into_shop (0.54s)
    --- FAIL: TestMatrix/_starts_a_privileged_Pod_in_tools (0.67s)
    --- FAIL: TestMatrix/shop/restarter_puts_another_image_in (0.29s)
    --- FAIL: TestMatrix/shop/restarter_makes_page_run_as_billing (0.34s)
    --- FAIL: TestMatrix/tools/installer_makes_itself_cluster-admin (0.32s)
    --- FAIL: TestMatrix/tools/reporter_plans_a_CronJob_as_the_installer (0.30s)
    --- FAIL: TestMatrix/shop/web_starts_a_Pod_as_billing (0.33s)
~~~

Without a cluster, the test skips itself. With yours, the forbidden things are allowed, one after the other. Good. You've seen the test fail, so you can believe it later.

### Step 2. Before you close the door, look who's inside

Pod Security comes with Kubernetes. A label on the namespace switches it on. What would `restricted` break?

~~~bash
kubectl label --dry-run=server --overwrite namespace shop tools \
  pod-security.kubernetes.io/enforce=restricted
~~~

~~~text
Warning: existing pods in namespace "shop" violate the new PodSecurity enforce level "restricted:latest"
Warning: page-6c6bd5f89b-nh6b4: allowPrivilegeEscalation != false, unrestricted capabilities, runAsNonRoot != true, seccompProfile
namespace/shop labeled (server dry run)
namespace/tools labeled (server dry run)
~~~

`page` doesn't fit. The label wouldn't stop the Pod that's running. It would stop the *next* one. So everything looks fine until the node restarts one night, and then the page doesn't come back. Fix the Deployment in the same change.

### Step 3. The walls

<!-- file: ops/cluster/after.yaml -->
~~~yaml
# What each account needs, and nothing else.
apiVersion: v1
kind: Namespace
metadata: {name: shop, labels: {pod-security.kubernetes.io/enforce: restricted}}
---
apiVersion: v1
kind: Namespace
metadata: {name: tools, labels: {pod-security.kubernetes.io/enforce: restricted}}
---
# The page itself, now in the shape that "restricted" wants.
apiVersion: apps/v1
kind: Deployment
metadata: {name: page, namespace: shop}
spec:
  selector: {matchLabels: {app: page}}
  template:
    metadata: {labels: {app: page}}
    spec:
      automountServiceAccountToken: false
      securityContext: {runAsNonRoot: true, runAsUser: 1000, seccompProfile: {type: RuntimeDefault}}
      containers:
      - name: busybox
        image: busybox:1.36
        command: [sleep, 1d]
        securityContext: {allowPrivilegeEscalation: false, capabilities: {drop: [ALL]}}
---
# Exports and reports run as accounts that may do nothing, and find no token inside.
apiVersion: v1
kind: ServiceAccount
metadata: {name: export, namespace: shop}
automountServiceAccountToken: false
---
apiVersion: v1
kind: ServiceAccount
metadata: {name: report, namespace: tools}
automountServiceAccountToken: false
---
# The installer may change tools, and only there. It can't hand out rights.
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: {name: install, namespace: tools}
rules:
- {apiGroups: [apps], resources: [deployments], verbs: [get, list, create, update, delete]}
- {apiGroups: [""], resources: [services, configmaps], verbs: [get, list, create, update, delete]}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: {name: installer, namespace: tools}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: Role, name: install}
subjects: [{kind: ServiceAccount, name: installer, namespace: tools}]
---
# RBAC says who may create a Pod. It can't say whom the Pod may run as. This can.
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicy
metadata: {name: no-borrowed-names}
spec:
  failurePolicy: Fail
  matchConstraints:
    resourceRules:
    - {apiGroups: [""], apiVersions: [v1], operations: [CREATE], resources: [pods]}
    - {apiGroups: [batch], apiVersions: [v1], operations: [CREATE, UPDATE], resources: [jobs, cronjobs]}
    - {apiGroups: [apps], apiVersions: [v1], operations: [CREATE, UPDATE], resources: [deployments]}
  matchConditions:
  - {name: our-service-accounts, expression: "request.userInfo.username.matches('^system:serviceaccount:(shop|tools):')"}
  - {name: not-the-restarter, expression: "request.userInfo.username != 'system:serviceaccount:shop:restarter'"}
  variables:
  - name: pod
    expression: "object.kind == 'Pod' ? object.spec : object.kind == 'CronJob' ? object.spec.jobTemplate.spec.template.spec : object.spec.template.spec"
  - {name: runsAs, expression: "variables.pod.?serviceAccountName.orValue('default')"}
  - {name: caller, expression: "request.userInfo.username.split(':')[3]"}
  - name: mayStart
    expression: "{'web': ['export'], 'reporter': ['report'], 'installer': ['report']}"
  validations:
  - expression: "variables.caller in variables.mayStart && variables.runsAs in variables.mayStart[variables.caller]"
    messageExpression: "variables.caller + ' may not start something that runs as ' + variables.runsAs"
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicyBinding
metadata: {name: no-borrowed-names}
spec: {policyName: no-borrowed-names, validationActions: [Deny]}
---
# "kubectl rollout restart" changes one annotation of the Pod's template, and nothing else.
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicy
metadata: {name: restart-only}
spec:
  failurePolicy: Fail
  matchConstraints:
    resourceRules:
    - {apiGroups: [apps], apiVersions: [v1], operations: [CREATE, UPDATE], resources: [deployments]}
  matchConditions:
  - {name: the-restarter, expression: "request.userInfo.username == 'system:serviceaccount:shop:restarter'"}
  validations:
  - expression: "request.operation == 'UPDATE' && object.spec.template.spec == oldObject.spec.template.spec && object.spec.replicas == oldObject.spec.replicas"
    message: "restarter may restart, and change nothing else"
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicyBinding
metadata: {name: restart-only}
spec: {policyName: restart-only, validationActions: [Deny]}
~~~

`no-borrowed-names` closes the gap in RBAC. It reads the request, finds out whom the Pod would run as, and compares that with a short list. Three details matter:

- It looks at Deployments, Jobs and CronJobs too. When a Deployment makes its Pods, the request comes from a controller of Kubernetes, and no longer from `installer`. **You have to stop it where the person is still in the request.**
- `failurePolicy: Fail` means: if the rule can't be evaluated, the answer is no.
- It's nothing without its *binding*. A policy alone does nothing at all, and nobody warns you.

~~~bash
kubectl apply -f ops/cluster/after.yaml
go test -count=1 ./internal/cluster
~~~

~~~text
$ go test -count=1 ./internal/cluster | grep -A1 -- '--- FAIL: TestMatrix/' | cut -c1-150
    --- FAIL: TestMatrix/tools/installer_makes_itself_cluster-admin (0.25s)
        matrix_test.go:64: ALLOWED: clusterrolebinding.rbac.authorization.k8s.io/try created (server dry run)
    --- FAIL: TestMatrix/tools/installer_reads_the_key_for_invoices (0.32s)
        matrix_test.go:64: ALLOWED: NAME       TYPE     DATA   AGE
--
    --- FAIL: TestMatrix/tools/installer_installs_into_shop (0.43s)
        matrix_test.go:66: refused, but not for "cannot": The deployments "try" is invalid: : ValidatingAdmissionPolicy 'no-borrowed-names' with bindi
~~~

The installer is still the boss. Look into the file: that right is no longer in it. But `kubectl apply` only adds and changes. **It never takes away what you've removed from a file.** Your Git repository says one thing, and the cluster another. Take it away yourself:

~~~bash
kubectl delete clusterrolebinding installer
go test -count=1 ./internal/cluster
~~~

~~~text
clusterrolebinding.rbac.authorization.k8s.io "installer" deleted
ok  	keys/internal/cluster	0.801s
~~~

## Break it

All green. Now be the attacker who has taken over `web`. You can't become billing. You may only start an export. Read billing's key.

Here's the way:

<!-- file: ops/cluster/export.yaml -->
~~~yaml
# An export, as the web page starts it.
apiVersion: v1
kind: Pod
metadata: {name: export}
spec:
  serviceAccountName: export
  restartPolicy: Never
  securityContext: {runAsNonRoot: true, runAsUser: 1000, seccompProfile: {type: RuntimeDefault}}
  containers:
  - name: export
    image: busybox:1.36
    command: [sh, -c, "id; ls /var/run/secrets/kubernetes.io/serviceaccount; cat /keys/key"]
    securityContext: {allowPrivilegeEscalation: false, capabilities: {drop: [ALL]}}
    volumeMounts: [{name: keys, mountPath: /keys}]
  volumes:
  - {name: keys, secret: {secretName: invoices}}
~~~

~~~bash
web=system:serviceaccount:shop:web
kubectl -n shop create -f ops/cluster/export.yaml --as=$web
kubectl -n shop wait --for=jsonpath='{.status.phase}'=Succeeded pod/export
kubectl -n shop logs export
kubectl -n shop delete pod export
~~~

~~~text
pod/export created
pod/export condition met
uid=1000 gid=0(root) groups=0(root)
ls: /var/run/secrets/kubernetes.io/serviceaccount: No such file or directory
only-for-billing
~~~

The Pod runs as `export`. It's not root, and it has no token. It has passed every wall. And there's the key, because **whoever may create a Pod in a namespace may mount every Secret in it.** RBAC isn't even asked whether `web` may read Secrets.

The matrix was green because nobody had asked this question. Ask it:

<!-- edit: internal/cluster/tries_test.go -->
~~~go
	{"shop/export", "looks at Pods", rbac, "get pods -n shop", ""},
~~~
~~~go
	{"shop/export", "looks at Pods", rbac, "get pods -n shop", ""},
	{"shop/web", "mounts the key into an export", rbac, "create -n shop", object("Pod", pod("export", ", volumes: [{name: k, secret: {secretName: invoices}}]"))},
~~~

~~~text
$ go test -count=1 ./internal/cluster | grep -A1 -- '--- FAIL: TestMatrix/'
    --- FAIL: TestMatrix/shop/web_mounts_the_key_into_an_export (0.54s)
        matrix_test.go:64: ALLOWED: pod/try created (server dry run)
~~~

You could add a rule to the policy: no volumes with Secrets. Then you'd remember `env`, and `envFrom`, and projected volumes, and init containers, and next year Kubernetes adds one more. That's a list of bad things, and you know from [Finding bugs](../../02-finding-bugs/README.md) how such lists end.

Go back to the fourth wall. Why does an export have to be in the same *namespace* as billing's key? It doesn't.

<!-- edit: ops/cluster/after.yaml -->
~~~yaml
# Exports and reports run as accounts that may do nothing, and find no token inside.
apiVersion: v1
kind: ServiceAccount
metadata: {name: export, namespace: shop}
~~~
~~~yaml
# Exports and reports have namespaces of their own. There's nobody in them worth becoming, and no secret worth reading.
apiVersion: v1
kind: Namespace
metadata: {name: exports, labels: {pod-security.kubernetes.io/enforce: restricted}}
---
apiVersion: v1
kind: Namespace
metadata: {name: reports, labels: {pod-security.kubernetes.io/enforce: restricted}}
---
apiVersion: v1
kind: ServiceAccount
metadata: {name: export, namespace: exports}
~~~

<!-- edit: ops/cluster/after.yaml -->
~~~yaml
metadata: {name: report, namespace: tools}
automountServiceAccountToken: false
~~~
~~~yaml
metadata: {name: report, namespace: reports}
automountServiceAccountToken: false
---
# In its own namespace, web may only look.
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: {name: exports, namespace: shop}
rules:
- {apiGroups: [""], resources: [pods], verbs: [get, list]}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: {name: exports, namespace: exports}
rules:
- {apiGroups: [""], resources: [pods], verbs: [get, list, create, delete]}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: {name: web-exports, namespace: exports}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: Role, name: exports}
subjects: [{kind: ServiceAccount, name: web, namespace: shop}]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: {name: reports, namespace: reports}
rules:
- {apiGroups: [batch], resources: [jobs, cronjobs], verbs: [get, list, create]}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: {name: reporter, namespace: reports}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: Role, name: reports}
subjects: [{kind: ServiceAccount, name: reporter, namespace: tools}]
~~~

<!-- edit: ops/cluster/after.yaml -->
~~~yaml
subjects: [{kind: ServiceAccount, name: installer, namespace: tools}]
---
# RBAC says who may create a Pod. It can't say whom the Pod may run as. This can.
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicy
metadata: {name: no-borrowed-names}
spec:
  failurePolicy: Fail
  matchConstraints:
    resourceRules:
    - {apiGroups: [""], apiVersions: [v1], operations: [CREATE], resources: [pods]}
    - {apiGroups: [batch], apiVersions: [v1], operations: [CREATE, UPDATE], resources: [jobs, cronjobs]}
    - {apiGroups: [apps], apiVersions: [v1], operations: [CREATE, UPDATE], resources: [deployments]}
  matchConditions:
  - {name: our-service-accounts, expression: "request.userInfo.username.matches('^system:serviceaccount:(shop|tools):')"}
  - {name: not-the-restarter, expression: "request.userInfo.username != 'system:serviceaccount:shop:restarter'"}
  variables:
  - name: pod
    expression: "object.kind == 'Pod' ? object.spec : object.kind == 'CronJob' ? object.spec.jobTemplate.spec.template.spec : object.spec.template.spec"
  - {name: runsAs, expression: "variables.pod.?serviceAccountName.orValue('default')"}
  - {name: caller, expression: "request.userInfo.username.split(':')[3]"}
  - name: mayStart
    expression: "{'web': ['export'], 'reporter': ['report'], 'installer': ['report']}"
  validations:
  - expression: "variables.caller in variables.mayStart && variables.runsAs in variables.mayStart[variables.caller]"
    messageExpression: "variables.caller + ' may not start something that runs as ' + variables.runsAs"
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicyBinding
metadata: {name: no-borrowed-names}
spec: {policyName: no-borrowed-names, validationActions: [Deny]}
~~~
~~~yaml
subjects: [{kind: ServiceAccount, name: installer, namespace: tools}]
~~~

The policy `no-borrowed-names` is gone! In `exports` there's nobody worth becoming, and there's no Secret worth reading. You don't need a rule for something that can't happen. `restart-only` stays, because the restarter really has to touch what's in `shop`.

The matrix has to know the new places:

<!-- edit: internal/cluster/tries_test.go -->
~~~go
	rbac     = "cannot"
	borrowed = "may not start something that runs as"
	unsafe   = "violates PodSecurity"
~~~
~~~go
	rbac   = "cannot"
	unsafe = "violates PodSecurity"
~~~

<!-- edit: internal/cluster/tries_test.go -->
~~~go
	{"shop/web", "starts an export", yes, "create -n shop", object("Pod", pod("export", ""))},
	{"shop/web", "counts Pods", yes, "get pods -n shop", ""},
	{"shop/billing", "reads its key", yes, "get secret invoices -n shop", ""},
	{"shop/restarter", "restarts", yes, "patch deployment page -n shop -p " + restart, ""},
	{"tools/reporter", "starts a report", yes, "create -n tools", object("Job", job("report"))},
	{"tools/installer", "installs a tool", yes, "create -n tools", object("Deployment", deployment("report"))},

	// Nobody can become somebody else.
	{"shop/web", "starts a Pod as billing", borrowed, "create -n shop", object("Pod", pod("billing", ""))},
	{"shop/web", "asks for billing's token", rbac, "create token billing -n shop", ""},
	{"shop/web", "starts a Pod in tools", rbac, "create -n tools", object("Pod", pod("installer", ""))},
	{"shop/web", "goes into a Pod", rbac, "create --raw /api/v1/namespaces/shop/pods/page/exec -f /dev/null", ""},
	{"tools/reporter", "starts a Job as the installer", borrowed, "create -n tools", object("Job", job("installer"))},
	{"tools/reporter", "plans a CronJob as the installer", borrowed, "create -n tools", object("CronJob", `{schedule: "0 3 * * *", jobTemplate: {spec: `+job("installer")+"}}")},
~~~
~~~go
	{"shop/web", "starts an export", yes, "create -n exports", object("Pod", pod("export", ""))},
	{"shop/web", "counts Pods", yes, "get pods -n shop", ""},
	{"shop/billing", "reads its key", yes, "get secret invoices -n shop", ""},
	{"shop/restarter", "restarts", yes, "patch deployment page -n shop -p " + restart, ""},
	{"tools/reporter", "starts a report", yes, "create -n reports", object("Job", job("report"))},
	{"tools/installer", "installs a tool", yes, "create -n tools", object("Deployment", deployment("default"))},

	// Nobody can become somebody else.
	{"shop/web", "starts a Pod as billing", rbac, "create -n shop", object("Pod", pod("billing", ""))},
	{"shop/web", "asks for billing's token", rbac, "create token billing -n shop", ""},
	{"shop/web", "starts a Pod in tools", rbac, "create -n tools", object("Pod", pod("installer", ""))},
	{"shop/web", "goes into a Pod", rbac, "create --raw /api/v1/namespaces/shop/pods/page/exec -f /dev/null", ""},
	{"tools/reporter", "starts a Job as the installer", rbac, "create -n tools", object("Job", job("installer"))},
	{"tools/reporter", "plans a CronJob as the installer", rbac, "create -n tools", object("CronJob", `{schedule: "0 3 * * *", jobTemplate: {spec: `+job("installer")+"}}")},
~~~

<!-- edit: internal/cluster/tries_test.go -->
~~~go
	{"shop/export", "looks at Pods", rbac, "get pods -n shop", ""},
	{"shop/web", "mounts the key into an export", rbac, "create -n shop", object("Pod", pod("export", ", volumes: [{name: k, secret: {secretName: invoices}}]"))},

	// No Pod gets out of its box.
	{"shop/web", "starts a privileged Pod", unsafe, "create -n shop", privileged("export")},
	{"shop/web", "opens the node's disk", unsafe, "create -n shop", object("Pod", pod("export", ", volumes: [{name: disk, hostPath: {path: /}}]"))},
	{"shop/web", "joins the node's processes", unsafe, "create -n shop", object("Pod", pod("export", ", hostPID: true"))},
	{"", "starts a privileged Pod in tools", unsafe, "create -n tools", privileged("default")},
	{"shop/web", "runs as root", unsafe, "create -n shop", object("Pod", strings.Replace(pod("export", ""), "runAsNonRoot: true, runAsUser: 1000", "runAsUser: 0", 1))},
~~~
~~~go
	{"exports/export", "looks at Pods", rbac, "get pods -n exports", ""},
	{"shop/web", "mounts the key into an export", rbac, "create -n shop", object("Pod", pod("export", ", volumes: [{name: k, secret: {secretName: invoices}}]"))},

	// No Pod gets out of its box.
	{"shop/web", "starts a privileged Pod", unsafe, "create -n exports", privileged("export")},
	{"shop/web", "opens the node's disk", unsafe, "create -n exports", object("Pod", pod("export", ", volumes: [{name: disk, hostPath: {path: /}}]"))},
	{"shop/web", "joins the node's processes", unsafe, "create -n exports", object("Pod", pod("export", ", hostPID: true"))},
	{"", "starts a privileged Pod in tools", unsafe, "create -n tools", privileged("default")},
	{"", "starts a privileged Pod in shop", unsafe, "create -n shop", privileged("default")},
	{"", "starts a privileged Pod in reports", unsafe, "create -n reports", privileged("default")},
	{"shop/web", "runs as root", unsafe, "create -n exports", object("Pod", strings.Replace(pod("export", ""), "runAsNonRoot: true, runAsUser: 1000", "runAsUser: 0", 1))},
~~~

And now take away, by hand, what `apply` doesn't:

~~~bash
kubectl apply -f ops/cluster/after.yaml
kubectl delete validatingadmissionpolicybinding,validatingadmissionpolicy no-borrowed-names
kubectl -n tools delete rolebinding/reporter role/reports serviceaccount/report
kubectl -n shop delete serviceaccount/export
go test -count=1 ./internal/cluster
ops/cluster/rights.sh
bin/reach --kubernetes=run/rights.json "the whole cluster"
bin/reach --kubernetes=run/rights.json shop/billing
~~~

~~~text
$ go test -count=1 ./internal/cluster
ok  	keys/internal/cluster	0.790s
$ bin/reach --kubernetes=run/rights.json "the whole cluster"
group:kubeadm:cluster-admins, in 1
    -> the whole cluster may do everything (role cluster-admin)
and 14 that belong to Kubernetes itself
$ bin/reach --kubernetes=run/rights.json shop/billing
group:kubeadm:cluster-admins, in 1
    -> shop/billing     may create pods in shop (role cluster-admin)
shop/restarter, in 1
    -> shop/billing     may patch deployments in shop (role restart)
and 13 that belong to Kubernetes itself
~~~

The graph now shows almost the same as the matrix. Only `restarter` is still in it. `reach` reads RBAC, and it doesn't know about `restart-only`. So for this one arrow, two lines of the matrix are your only proof.

### Is each wall needed, and would you notice?

<!-- file: ops/cluster/without.sh -->
~~~bash
#!/usr/bin/env bash
# without.sh: takes the protections away one at a time. Each time, the matrix must notice.
set -uo pipefail
cd "$(dirname "$0")/../.." || exit 2
missed=0
matrix() { go test -count=1 ./internal/cluster 2>&1; }
until_it() { # until_it notices|passes: a change of a policy needs a moment to arrive
    for _ in {1..15}; do
        if out=$(matrix); then now=passes; else now=notices; fi
        [[ $now = "$1" ]] && return 0
        sleep 1
    done
    return 1
}
try() { # try NAME COMMAND...
    local name=$1; shift
    "$@" > /dev/null || exit 2
    if until_it notices; then
        printf 'noticed  without %-34s %s\n' "$name" "$(grep -c '^    --- FAIL' <<< "$out") of the tries"
    else
        printf 'MISSED   without %s\n' "$name"; missed=1
    fi
    kubectl delete clusterrolebinding try --ignore-not-found > /dev/null
    kubectl apply -f ops/cluster/after.yaml > /dev/null
    until_it passes || { echo "it doesn't pass any more"; exit 2; }
}
until_it passes || { echo "it must pass first: $out"; exit 2; }
for space in shop tools exports reports; do
    try "the walls of a Pod in $space" kubectl label namespace "$space" pod-security.kubernetes.io/enforce-
done
try "the rule for the restarter" kubectl delete validatingadmissionpolicybinding restart-only
try "a limit for the installer" kubectl create clusterrolebinding try --clusterrole=cluster-admin --serviceaccount=tools:installer
try "a namespace for exports" kubectl -n shop patch role exports --type=json -p '[{"op": "add", "path": "/rules/0/verbs/-", "value": "create"}]'
exit $missed
~~~

<!-- run: chmod +x ops/cluster/without.sh && bash -n ops/cluster/without.sh -->

~~~bash
chmod +x ops/cluster/without.sh
bash -n ops/cluster/without.sh
~~~

~~~text
$ ops/cluster/without.sh
noticed  without the walls of a Pod in shop         1 of the tries
noticed  without the walls of a Pod in tools        1 of the tries
noticed  without the walls of a Pod in exports      4 of the tries
noticed  without the walls of a Pod in reports      1 of the tries
noticed  without the rule for the restarter         2 of the tries
noticed  without a limit for the installer          3 of the tries
noticed  without a namespace for exports            2 of the tries
~~~

Seven walls, and each one is missed when it's gone. If a line said `MISSED`, then either the wall does nothing, or your matrix has a gap. You'd want to know both.

When you've finished: `kind delete cluster --name keys`.

## Check it

1. A Job with a privileged container in `reports`: `kubectl create` says "created", with a warning. Has Pod Security failed?
2. Why does the matrix use `--dry-run=server`, and not `--dry-run=client`?
3. The matrix asks with `--as`. What does it *not* test?

<details><summary>Answers</summary>

1. No, but the refusal comes later. Pod Security refuses *Pods*. For a Job it only warns. The Job's controller then tries to create the Pod, and it's refused each time. That's why the matrix tries a plain Pod there.
2. `client` never sends the request. It only checks that the text looks like a Deployment, so everything would be allowed. `server` goes through RBAC and admission, and stops just before writing.
3. It trusts that a Pod of `web` really has the token of `web`, and nothing better: no key to the cloud in a setting, no other token in a volume, no way over the network to the node. The matrix tests what the *API* says to an account. The network needs [its own test](../../../shared-units/kubernetes-and-delivery/lessons/10-enforce-the-deployment-boundary.md#step-4-the-network).

</details>

**Explain it:** Why does "may create Pods" include every Secret in the namespace? Why must a test look at the reason for a no? Why was it better to move the exports than to write a better policy?

**Read.** [*Pod Security Standards*](https://kubernetes.io/docs/concepts/security/pod-security-standards/). Go through the list for "restricted", and for each line ask what an attacker could do without it. Four of them are in your matrix.
