# 00 Before you start

> Shared unit: Kubernetes and delivery · Time: ~2 h · Builds on: [Core 03](../../../../2-core/03-docker-and-postgres/README.md), [Core 07](../../../../2-core/07-distributed-systems-fundamentals/README.md) and [Core 08](../../../../2-core/08-shipping-safely/README.md)

## What this unit is about

So far Switchyard has run on one machine: the jobs API, worker and PostgreSQL under Docker Compose in Core 03, and the Raft metadata peers and gateway as local processes in Core 07 and 08. When a process died, you restarted it. When you wanted a new version, you stopped the old one and started the new one, and for a moment nothing was serving.

In production that doesn't scale. There are many machines, any of them can fail, processes crash at 3 a.m., and new versions ship several times a day. Something has to keep the system running *as described*, without a person typing commands.

**Kubernetes** is that something. You give it a description of what should be running: "one jobs API, from this image, with these health checks; three metadata peers, each with its own disk". Kubernetes compares that with what *is* running, all the time, and acts to close the gap. A crashed process is restarted. A deleted one is replaced. A new version is rolled out a few copies at a time. In this curriculum's terms, Kubernetes is a **control plane**: it decides and corrects, while your programs, the data plane, do the work.

This unit puts the whole of Switchyard on a Kubernetes cluster, then uses it to ship releases safely: a canary that fails without hurting anyone, images identified and signed by their exact bytes, traces and alerts that tell you whether to continue, an autoscaler with as little permission as possible, and network rules that block what shouldn't happen.

## The words, once

Each lesson explains these properly when they first matter.

| Word | Meaning here |
|---|---|
| Cluster | A set of machines (nodes) run by Kubernetes as one system |
| Node | One machine in the cluster. Here, one Docker container pretending to be a machine |
| Pod | The smallest thing Kubernetes runs: one or more containers sharing a network address |
| Deployment | "Keep N identical Pods of this template running", replacing any that die |
| StatefulSet | Like a Deployment, but each Pod has a fixed name and its own disk |
| Service | A stable name and address for a changing set of Pods |
| Namespace | A named area of the cluster, so lab objects don't mix with others |
| Probe | A check the node runs against a container: started? ready for traffic? still alive? |
| Helm chart | A package of Kubernetes manifests with settings you can change at install time |
| Image digest | `sha256:…`: the identity of an image's exact bytes, unlike a tag, which can move |
| kind | "Kubernetes in Docker": a real cluster whose nodes are containers on your machine |
| kubectl | The command-line client that talks to a cluster's API |

## What you need

- **Go and Rust from the core,** and **Docker**, from Core 03.
- **kind, kubectl and Helm**, to run and drive the cluster.
- **Cosign and Syft**, for signing images and listing their contents (lesson 06).
- **Python 3 and OpenSSL 3**, for helper scripts and certificates.
- **promtool**, or Docker, which can run it from the Prometheus image (lesson 08).

The lessons were captured with these versions:

~~~text
$ kind version && kubectl version --client | head -1 && helm version --short
kind v0.33.0 go1.26.7 linux/amd64
Client Version: v1.37.1
v4.3.0+gbec5b06
$ cosign version 2>&1 | grep GitVersion && syft version | grep "^Version"
GitVersion:    v3.1.6
Version:       1.57.2
$ go version && openssl version && docker version --format "{{.Server.Version}}"
go version go1.26.6 linux/amd64
OpenSSL 3.0.13 30 Jan 2024 (Library: OpenSSL 3.0.13 30 Jan 2024)
29.7.1
~~~

Newer patch versions are fine. kind matters most: each kind release supports particular Kubernetes node images, and v0.33.0 uses Kubernetes v1.37.0 by default. Install guides: [kind](https://kind.sigs.k8s.io/docs/user/quick-start/#installation), [kubectl](https://kubernetes.io/docs/tasks/tools/), [Helm](https://helm.sh/docs/intro/install/), [Cosign](https://docs.sigstore.dev/cosign/system_config/installation/), [Syft](https://github.com/anchore/syft#installation).

Fetch the images the lab uses now, so later lessons don't stop to download them:

~~~bash
for image in ubuntu:24.04 postgres:17 registry:3 curlimages/curl:8.18.0 \
  otel/opentelemetry-collector:0.162.0 prom/prometheus:v3.15.0 grafana/grafana:13.2.3; do
  docker pull "$image"
done
~~~

## Set up a working directory

This unit deploys code you already wrote: the jobs path from Core 03 and the metadata path from Core 08 (which includes Core 07's Raft). Each is its own Go module, so each keeps its own directory:

~~~text
~/blueprint/delivery/
  jobs/       your finished Core 03 code
  core/       your finished Core 08 code
  delivery/   new Go code for this unit (lesson 02 on)
  chart/      the Helm chart (lesson 01 on)
  ops/        build, release and lab scripts (lesson 01 on)
~~~

From your Blueprint checkout:

~~~bash
export blueprint="$PWD"
mkdir -p ~/blueprint/delivery && cd ~/blueprint/delivery
~~~

Then copy your finished Core 03 tree into `jobs/` and your finished Core 08 tree into `core/`. If you'd rather start from the reference code, the Blueprint's replay tool rebuilds each one from its lessons and prints the directory it built:

~~~bash
python3 "$blueprint/scripts/replay_lessons.py" --keep "$blueprint/2-core/03-docker-and-postgres"
python3 "$blueprint/scripts/replay_lessons.py" --keep "$blueprint/2-core/08-shipping-safely"
~~~

Copy each printed directory's contents into `jobs/` and `core/`. (Core 08's replay rebuilds Core 07 first, so it takes a few minutes.)

<!-- continue: ../../../../2-core/03-docker-and-postgres into jobs -->
<!-- continue: ../../../../2-core/08-shipping-safely into core -->

## Create the cluster

Give the lab its own kubeconfig file, the file that tells `kubectl` which cluster to talk to and how to log in. Keeping it separate means no command in this unit can reach a real cluster you might have configured elsewhere:

~~~bash
mkdir -p .lab
export KUBECONFIG="$PWD/.lab/kubeconfig"
kind create cluster --name blueprint-delivery --kubeconfig .lab/kubeconfig
kubectl config current-context
kubectl wait --for=condition=Ready node --all --timeout=120s
kubectl get nodes
~~~

~~~text
$ kind create cluster --name blueprint-delivery --kubeconfig .lab/kubeconfig
Creating cluster "blueprint-delivery" ...
 • Ensuring node image (kindest/node:v1.37.0) 🖼️  ...
 ✓ Ensuring node image (kindest/node:v1.37.0) 🖼️
 • Preparing nodes 📦   ...
 ✓ Preparing nodes 📦
 • Writing configuration 📜  ...
 ✓ Writing configuration 📜
 • Starting control-plane 🕹️  ...
 ✓ Starting control-plane 🕹️
 • Installing CNI 🔌  ...
 ✓ Installing CNI 🔌
 • Installing StorageClass 💾  ...
 ✓ Installing StorageClass 💾
Set kubectl context to "kind-blueprint-delivery"
You can now use your cluster with:

kubectl cluster-info --context kind-blueprint-delivery --kubeconfig .lab/kubeconfig

Not sure what to do next? 😅  Check out https://kind.sigs.k8s.io/docs/user/quick-start/
$ kubectl config current-context
kind-blueprint-delivery
$ kubectl wait --for=condition=Ready node --all --timeout=120s
node/blueprint-delivery-control-plane condition met
$ kubectl get nodes
NAME                               STATUS   ROLES           AGE   VERSION
blueprint-delivery-control-plane   Ready    control-plane   23s   v1.37.0
~~~

- `kind create cluster` started one Docker container, `blueprint-delivery-control-plane`, running a complete Kubernetes v1.37.0: the API server, the scheduler, the controllers, and a **kubelet**, the agent that runs Pods on a node. It also installed a network plugin (CNI) so Pods can reach each other, and a StorageClass so Pods can ask for disks.
- The context is `kind-blueprint-delivery`. Check it before any command that changes things: it's the only cluster these lessons should ever touch.
- The node reports `Ready` once its network is up.

`.lab/` will also hold generated secrets and keys. If your directory is a Git repository, add `.lab/` to `.gitignore` now.

If you open a new terminal later, `cd ~/blueprint/delivery` and export `KUBECONFIG` and `blueprint` again. If you restart your computer, the cluster's container stops; `docker start blueprint-delivery-control-plane` brings it back.

## The map

| Lesson | You build | You run |
|---|---|---|
| 01 | The runtime image and a first Helm chart | The jobs API as a Deployment; a replaced Pod that forgot its jobs; a liveness check that restarts a healthy container |
| 02 | A small reverse proxy, and stable, canary and entry Services | A slow start watched through EndpointSlices; DNS names; a candidate route |
| 03 | PostgreSQL on a persistent claim, migrations and secrets | A job that survives Pod replacement |
| 04 | A TLS bridge for Raft, and a StatefulSet of three voters | An election across Pods; a voter replaced with its own disk |
| 05 | A canary fault, rendered and deployed | A candidate that runs but is never ready, while stable keeps serving |
| 06 | A lab registry, signing and an SBOM, and a promotion script | A release identified by digest; an unsigned image refused |
| 07 | Trace export to an OpenTelemetry Collector | One request's spans across two proxies |
| 08 | Prometheus rules and a Grafana dashboard | A burn-rate alert firing for the canary, and clearing |
| 09 | A controller that scales workers from the queue backlog | Workers scaling up, with permission to change nothing else |
| 10 | Pod Security, RBAC and network policy | Allowed and denied paths, then the full live gate |

Read more: Kubernetes documentation, [Overview](https://kubernetes.io/docs/concepts/overview/), especially "Why you need Kubernetes and what it can do".
