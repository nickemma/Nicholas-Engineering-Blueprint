# 09 Get workload identities from the platform

> Shared unit: Tenancy and abuse control · Time: ~8 h · Builds on: 08, and the whole [Kubernetes and delivery](../../kubernetes-and-delivery/README.md) unit

## The problem

Lessons 01–08 gave every *tenant* a short-lived, signed identity. This lesson does the same for the *services*. The metadata path you deployed in the Kubernetes unit still proves who its programs are with certificates you made by hand, and that has three costs.

**They expire, and nothing renews them.** Core 08's `pki.sh` and the Kubernetes unit's `lab-secrets.sh` issued every certificate for one day. If your cluster is older than that, start it and look:

~~~bash
docker start blueprint-delivery-control-plane blueprint-delivery-registry
cd ~/blueprint/delivery && export KUBECONFIG="$PWD/.lab/kubeconfig"
~~~

(Set `blueprint` to your Blueprint checkout too, as in that unit's lesson 00.)

~~~text
$ kubectl -n delivery-steps get pods -l app=metadata
NAME         READY   STATUS    RESTARTS   AGE
metadata-0   3/3     Running   0          21s
metadata-1   3/3     Running   0          24s
metadata-2   3/3     Running   0          4m37s
$ for i in 0 1 2; do kubectl -n delivery-steps logs metadata-$i -c metad; done
recovered peer=1 bytes=0
listening peer=1
recovered peer=2 bytes=0
listening peer=2
recovered peer=3 bytes=0
listening peer=3
$ kubectl -n delivery-steps get secret switchyard-peers -o jsonpath="{.data.1\.crt}" | base64 -d | openssl x509 -noout -subject -enddate -ext subjectAltName
subject=CN = metadata-1
notAfter=Dec  7 13:42:13 2026 GMT
X509v3 Subject Alternative Name: 
    DNS:metadata-1.metadata.delivery-steps.svc.cluster.local, URI:urn:switchyard:peer:2
$ date -u
Thu Dec 10 00:36:08 UTC 2026
$ kubectl -n delivery-steps exec metadata-0 -c peer-bridge -- ls /peer
0.crt
0.key
1.crt
1.key
2.crt
2.key
ca.crt
~~~

- Every Pod is `Running` and `3/3` ready. The readiness probes only check that the ports accept a TCP connection, and they still do.
- No voter logged `elected`. Each recovered its log and started listening, and that's all. Every Raft message crosses a TLS hop, and the certificates for it expired a day after you made them (here, on 7 December), so every vote request fails and no leader is ever chosen. The metadata service is down, and nothing in `kubectl get pods` says so.

**Every voter holds every voter's key.** The `switchyard-peers` Secret holds all three peer keys, and every metadata Pod mounts the whole Secret. `metadata-0` can sign as voter 2 or voter 3 whenever it likes. Lesson 04 of the Kubernetes unit checked that each message's sender matched its certificate, but the certificates themselves were never kept apart.

**Labels are not identity.** The Kubernetes unit's last "Break it" ran a Pod labelled `app=frontend-stable` and walked through the network policy. Whoever can create a Pod chooses its labels.

The fix is to stop copying credentials into Pods at all. The platform looks at each running program, decides who it is from facts it can check itself (its namespace, its service account, its Pod name, its container), and hands it a certificate that lives for minutes and is replaced before it expires. That's **workload identity**, and SPIFFE and SPIRE are the standard open-source way to do it.

## The mental model

~~~text
                      SPIRE server (namespace spire)
                      · the certificate authority for spiffe://switchyard.lab
                      · registration entries: "a workload with THESE selectors gets THIS ID"
                           ▲  1. node attestation: "I'm the agent on this node",
                           │     proved with a service account token the API server signed
                           │  3. "sign SVIDs for the entries on my node"
                      SPIRE agent (one per node, a DaemonSet)
                           ▲  2. workload attestation: a process connects to the agent's
                           │     Unix socket; the agent reads the caller's PID from the socket,
                           │     finds its container, and asks the kubelet which Pod that is
                      the Workload API socket, mounted into each Pod by the SPIFFE CSI driver
                           ▲
 metadata-1 ─ gateway       → gets spiffe://switchyard.lab/metadata/gateway
            ─ peer-bridge   → gets spiffe://switchyard.lab/metadata/peer/2
 client Pod (service account metadata-writer) → gets spiffe://switchyard.lab/client/writer
~~~

The words:

| Word | Meaning here |
|---|---|
| SPIFFE ID | A URI that names a workload: `spiffe://<trust domain>/<path>`. The trust domain here is `switchyard.lab` |
| SVID | SPIFFE Verifiable Identity Document. Here, an X.509 certificate whose only name is the SPIFFE ID, in its URI SAN |
| Trust bundle | The CA certificates that SVIDs in a trust domain chain to. Each workload gets it with its SVID |
| Registration entry | A rule on the server: a SPIFFE ID, the selectors a workload must match (all of them), and a parent |
| Selector | A fact the agent checked: `k8s:ns:delivery-steps`, `k8s:sa:metadata`, `k8s:pod-name:metadata-1`, … |
| Attestation | Proving who you are from facts someone else can check: the node with a signed token, a workload from the kernel's and kubelet's view of it |
| Workload API | The agent's gRPC API on a Unix socket. A program asks for its SVID; the agent works out who is asking |

Nothing in a Pod carries a secret it could copy. A program can only ask, and the agent answers according to **what it is**, not what it says it is. The SVID lives for five minutes in this lab (an hour is common in production), and the agent replaces it at about half its life, so a leaked one is soon worthless.

Two things are **not** in the picture. The Pod's own service account token isn't used: the metadata Pods keep `automountServiceAccountToken: false`. And there's no Secret: the old `switchyard-gateway` and `switchyard-peers` Secrets stop being mounted at all.

## The pattern

**Identify workloads by what the platform can verify, issue short-lived credentials on demand, and rotate them without restarts.** Code never loads a certificate from a file. It asks a source for the current one on every TLS handshake, so a new SVID is in use the moment it arrives. Each server also asks for **one** ID by name, and the client checks the server's SPIFFE ID, not a DNS name: the ID *is* the name.

## Before you start

This lesson and the next change the Kubernetes lab, not the tenancy lab. Work in the Kubernetes unit's directory, `~/blueprint/delivery`, with its cluster running and `delivery-steps` deployed as that unit left it. If you rebuilt the cluster since, lesson 00 to lesson 10 of the [Kubernetes and delivery](../../kubernetes-and-delivery/README.md) unit bring it back. Your metadata Pods may still be electing leaders if your certificates haven't expired yet; the lesson works the same either way.

<!-- continue: ../../kubernetes-and-delivery -->

The kind node pulls the SPIRE images itself the first time you apply them, as it did for PostgreSQL and Grafana. (Don't `kind load` them: Docker keeps only your machine's platform of a pulled image, and `kind load` asks for every platform, so it fails with `content digest … not found`.)

## Build it

### Step 1: The SPIRE server

The server is the certificate authority for `spiffe://switchyard.lab` and holds the registration entries. Create `ops/spire/server.yaml`:

<!-- file: ops/spire/server.yaml -->
~~~yaml
apiVersion: v1
kind: Namespace
metadata:
  name: spire
  labels: {pod-security.kubernetes.io/enforce: privileged}
---
apiVersion: v1
kind: ServiceAccount
metadata: {name: spire-server, namespace: spire}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata: {name: spire-server}
rules:
- apiGroups: [authentication.k8s.io]
  resources: [tokenreviews]
  verbs: [create]
- apiGroups: [""]
  resources: [nodes, pods]
  verbs: [get]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata: {name: spire-server}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: spire-server}
subjects: [{kind: ServiceAccount, name: spire-server, namespace: spire}]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: {name: spire-bundle, namespace: spire}
rules:
- apiGroups: [""]
  resources: [configmaps]
  resourceNames: [spire-bundle]
  verbs: [get, patch]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: {name: spire-bundle, namespace: spire}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: Role, name: spire-bundle}
subjects: [{kind: ServiceAccount, name: spire-server, namespace: spire}]
---
apiVersion: v1
kind: ConfigMap
metadata: {name: spire-bundle, namespace: spire}
---
apiVersion: v1
kind: ConfigMap
metadata: {name: spire-server, namespace: spire}
data:
  server.conf: |
    server {
      bind_address = "0.0.0.0"
      bind_port = "8081"
      trust_domain = "switchyard.lab"
      data_dir = "/run/spire/data"
      log_level = "DEBUG"
      ca_ttl = "24h"
      default_x509_svid_ttl = "5m"
    }
    plugins {
      DataStore "sql" {
        plugin_data {
          database_type = "sqlite3"
          connection_string = "/run/spire/data/datastore.sqlite3"
        }
      }
      NodeAttestor "k8s_psat" {
        plugin_data {
          clusters = {
            "blueprint-delivery" = {
              service_account_allow_list = ["spire:spire-agent"]
            }
          }
        }
      }
      KeyManager "disk" {
        plugin_data { keys_path = "/run/spire/data/keys.json" }
      }
      Notifier "k8sbundle" {
        plugin_data { namespace = "spire" }
      }
    }
    health_checks {
      listener_enabled = true
      bind_address = "0.0.0.0"
      bind_port = "8080"
    }
---
apiVersion: v1
kind: Service
metadata: {name: spire-server, namespace: spire}
spec:
  selector: {app: spire-server}
  ports: [{name: grpc, port: 8081, targetPort: 8081}]
---
apiVersion: apps/v1
kind: StatefulSet
metadata: {name: spire-server, namespace: spire}
spec:
  serviceName: spire-server
  replicas: 1
  selector: {matchLabels: {app: spire-server}}
  template:
    metadata: {labels: {app: spire-server}}
    spec:
      serviceAccountName: spire-server
      containers:
      - name: spire-server
        image: ghcr.io/spiffe/spire-server:1.16.0
        imagePullPolicy: IfNotPresent
        args: [-config, /run/spire/config/server.conf]
        ports: [{containerPort: 8081}]
        readinessProbe:
          httpGet: {path: /ready, port: 8080}
          periodSeconds: 2
        volumeMounts:
        - {name: config, mountPath: /run/spire/config, readOnly: true}
        - {name: data, mountPath: /run/spire/data}
      volumes:
      - name: config
        configMap: {name: spire-server}
  volumeClaimTemplates:
  - metadata: {name: data}
    spec:
      accessModes: [ReadWriteOnce]
      resources: {requests: {storage: 64Mi}}
~~~

- The namespace is labelled `privileged`: the agent and the CSI driver below need host access, which the `restricted` profile on `delivery-steps` would refuse. Keeping them in their own namespace keeps `delivery-steps` restricted.
- The `spire-server` ClusterRole lets the server create **TokenReviews**, asking the API server "did you sign this token, and for which service account?", and read Pods and Nodes. That's how it checks an agent.
- `spire-bundle` is a ConfigMap the server keeps up to date with the trust bundle (the `k8sbundle` notifier), and the only one it may write. Agents read it to trust the server the first time they connect.
- `trust_domain = "switchyard.lab"`. `ca_ttl = "24h"`: the server's own CA certificate lives for a day and the server rotates it itself. `default_x509_svid_ttl = "5m"`: every SVID lives five minutes, short enough to watch rotation in this lesson.
- `k8s_psat` is the node attestor: an agent proves itself with a **projected service account token** (a short-lived token with a chosen audience) for exactly the service account `spire:spire-agent` in the cluster named `blueprint-delivery`.
- `KeyManager "disk"` and the SQLite datastore live on a persistent claim, so the CA's keys and the entries survive a server restart.

Apply it and wait:

~~~text
$ kubectl apply -f ops/spire/server.yaml
namespace/spire created
serviceaccount/spire-server created
clusterrole.rbac.authorization.k8s.io/spire-server created
clusterrolebinding.rbac.authorization.k8s.io/spire-server created
role.rbac.authorization.k8s.io/spire-bundle created
rolebinding.rbac.authorization.k8s.io/spire-bundle created
configmap/spire-bundle created
configmap/spire-server created
service/spire-server created
statefulset.apps/spire-server created
$ kubectl -n spire rollout status statefulset/spire-server --timeout=120s
Waiting for 1 pods to be ready...
partitioned roll out complete: 1 new pods have been updated...
~~~

### Step 2: The agent and the CSI driver

Create `ops/spire/agent.yaml`:

<!-- file: ops/spire/agent.yaml -->
~~~yaml
apiVersion: v1
kind: ServiceAccount
metadata: {name: spire-agent, namespace: spire}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata: {name: spire-agent}
rules:
- apiGroups: [""]
  resources: [pods, nodes, nodes/proxy]
  verbs: [get]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata: {name: spire-agent}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: spire-agent}
subjects: [{kind: ServiceAccount, name: spire-agent, namespace: spire}]
---
apiVersion: v1
kind: ConfigMap
metadata: {name: spire-agent, namespace: spire}
data:
  agent.conf: |
    agent {
      data_dir = "/run/spire"
      log_level = "DEBUG"
      server_address = "spire-server"
      server_port = "8081"
      socket_path = "/run/spire/sockets/spire-agent.sock"
      trust_bundle_path = "/run/spire/bundle/bundle.crt"
      trust_domain = "switchyard.lab"
    }
    plugins {
      NodeAttestor "k8s_psat" {
        plugin_data { cluster = "blueprint-delivery" }
      }
      KeyManager "memory" {
        plugin_data {}
      }
      WorkloadAttestor "k8s" {
        plugin_data { skip_kubelet_verification = true }
      }
    }
---
apiVersion: apps/v1
kind: DaemonSet
metadata: {name: spire-agent, namespace: spire}
spec:
  selector: {matchLabels: {app: spire-agent}}
  template:
    metadata: {labels: {app: spire-agent}}
    spec:
      hostPID: true
      hostNetwork: true
      dnsPolicy: ClusterFirstWithHostNet
      serviceAccountName: spire-agent
      containers:
      - name: spire-agent
        image: ghcr.io/spiffe/spire-agent:1.16.0
        imagePullPolicy: IfNotPresent
        args: [-config, /run/spire/config/agent.conf]
        volumeMounts:
        - {name: config, mountPath: /run/spire/config, readOnly: true}
        - {name: bundle, mountPath: /run/spire/bundle, readOnly: true}
        - {name: token, mountPath: /var/run/secrets/tokens}
        - {name: sockets, mountPath: /run/spire/sockets}
      volumes:
      - name: config
        configMap: {name: spire-agent}
      - name: bundle
        configMap: {name: spire-bundle}
      - name: token
        projected:
          sources:
          - serviceAccountToken: {path: spire-agent, expirationSeconds: 7200, audience: spire-server}
      - name: sockets
        hostPath: {path: /run/spire/agent-sockets, type: DirectoryOrCreate}
~~~

- One agent per node (a DaemonSet). It runs in the host's network and PID namespaces (`hostNetwork`, `hostPID`): it has to see every process on the node to work out which container a caller is in.
- `token` is the projected token it attests with, with audience `spire-server`, so it's useless against the API server or anything else.
- The `k8s` workload attestor asks the kubelet for the Pod list (`nodes/proxy` in its ClusterRole). `skip_kubelet_verification = true` skips checking the kubelet's serving certificate, which kind signs with its own CA. A production cluster gives the agent that CA instead.
- `socket_path` is where the Workload API listens: inside `/run/spire/sockets`, a directory on the node (`hostPath`).

Workloads in `delivery-steps` can't mount a `hostPath`: the restricted profile forbids it. The **SPIFFE CSI driver** mounts the agent's socket directory into a Pod as an inline volume instead, which the profile allows. Create `ops/spire/csi.yaml`:

<!-- file: ops/spire/csi.yaml -->
~~~yaml
apiVersion: v1
kind: ServiceAccount
metadata:
  name: spiffe-csi-driver
  namespace: spire

---
apiVersion: apps/v1
kind: DaemonSet
metadata:
  name: spiffe-csi-driver
  namespace: spire
  labels:
    app: spiffe-csi-driver
spec:
  selector:
    matchLabels:
      app: spiffe-csi-driver
  template:
    metadata:
      namespace: spire
      labels:
        app: spiffe-csi-driver
    spec:
      serviceAccountName: spiffe-csi-driver
      containers:
        - name: spiffe-csi-driver
          image: ghcr.io/spiffe/spiffe-csi-driver:0.4.0
          imagePullPolicy: IfNotPresent
          args: [
            "-workload-api-socket-dir", "/spire-agent-socket",
            "-csi-socket-path", "/spiffe-csi/csi.sock",
          ]
          env:
            - name: MY_NODE_NAME
              valueFrom:
                fieldRef:
                  fieldPath: spec.nodeName
          volumeMounts:
            - mountPath: /spire-agent-socket
              name: spire-agent-socket-dir
            - mountPath: /spiffe-csi
              name: spiffe-csi-socket-dir
            - mountPath: /var/lib/kubelet/pods
              mountPropagation: Bidirectional
              name: mountpoint-dir
          securityContext:
            readOnlyRootFilesystem: true
            capabilities:
              drop:
                - all
            privileged: true
        - name: node-driver-registrar
          image: registry.k8s.io/sig-storage/csi-node-driver-registrar:v2.18.1
          imagePullPolicy: IfNotPresent
          args: [
            "-csi-address", "/spiffe-csi/csi.sock",
            "-kubelet-registration-path", "/var/lib/kubelet/plugins/csi.spiffe.io/csi.sock",
          ]
          volumeMounts:
            - mountPath: /spiffe-csi
              name: spiffe-csi-socket-dir
            - name: kubelet-plugin-registration-dir
              mountPath: /registration
      volumes:
        - name: spire-agent-socket-dir
          hostPath:
            path: /run/spire/agent-sockets
            type: DirectoryOrCreate
        - name: spiffe-csi-socket-dir
          hostPath:
            path: /var/lib/kubelet/plugins/csi.spiffe.io
            type: DirectoryOrCreate
        - name: mountpoint-dir
          hostPath:
            path: /var/lib/kubelet/pods
            type: Directory
        - name: kubelet-plugin-registration-dir
          hostPath:
            path: /var/lib/kubelet/plugins_registry
            type: Directory
---

apiVersion: storage.k8s.io/v1
kind: CSIDriver
metadata:
  name: "csi.spiffe.io"
spec:
  attachRequired: false
  podInfoOnMount: true
  fsGroupPolicy: None
  volumeLifecycleModes:
    - Ephemeral
~~~

- The driver container serves the CSI protocol on a socket the kubelet calls when a Pod asks for a `csi.spiffe.io` volume, and bind-mounts the agent's socket directory into that Pod, read-only.
- `node-driver-registrar` tells the kubelet the driver exists. `CSIDriver` declares it supports only ephemeral inline volumes, which is all a Pod needs.

Apply both:

~~~text
$ kubectl apply -f ops/spire/agent.yaml -f ops/spire/csi.yaml
serviceaccount/spire-agent created
clusterrole.rbac.authorization.k8s.io/spire-agent created
clusterrolebinding.rbac.authorization.k8s.io/spire-agent created
configmap/spire-agent created
daemonset.apps/spire-agent created
serviceaccount/spiffe-csi-driver created
daemonset.apps/spiffe-csi-driver created
csidriver.storage.k8s.io/csi.spiffe.io created
$ kubectl -n spire rollout status daemonset/spire-agent --timeout=120s && kubectl -n spire rollout status daemonset/spiffe-csi-driver --timeout=120s
Waiting for daemon set "spire-agent" rollout to finish: 0 of 1 updated pods are available...
daemon set "spire-agent" successfully rolled out
Waiting for daemon set "spiffe-csi-driver" rollout to finish: 0 of 1 updated pods are available...
daemon set "spiffe-csi-driver" successfully rolled out
$ kubectl -n spire get pods
NAME                      READY   STATUS    RESTARTS   AGE
spiffe-csi-driver-gg7f6   2/2     Running   0          2s
spire-agent-c8lpt         1/1     Running   0          2s
spire-server-0            1/1     Running   0          10s
~~~

Watch the agent prove itself, from both ends:

~~~text
$ kubectl -n spire logs daemonset/spire-agent | grep -E "node attestation|Node attestation|Renewing|Starting Workload"
time="2026-12-10T00:36:39Z" level=debug msg="No pre-existing agent SVID found. Will perform node attestation" subsystem_name=attestor
time="2026-12-10T00:36:39Z" level=info msg="SVID is not found. Starting node attestation" subsystem_name=attestor trust_domain_id="spiffe://switchyard.lab"
time="2026-12-10T00:36:39Z" level=info msg="Node attestation was successful" reattestable=true spiffe_id="spiffe://switchyard.lab/spire/agent/k8s_psat/blueprint-delivery/3b2be118-05d4-4b50-8afb-fd34a649186a" subsystem_name=attestor trust_domain_id="spiffe://switchyard.lab"
$ kubectl -n spire logs statefulset/spire-server | grep "Agent attestation request completed"
time="2026-12-10T00:36:39Z" level=info msg="Agent attestation request completed" address="10.244.0.1:55927" agent_id="spiffe://switchyard.lab/spire/agent/k8s_psat/blueprint-delivery/3b2be118-05d4-4b50-8afb-fd34a649186a" authorized_as=nobody authorized_via= caller_addr="10.244.0.1:55927" method=AttestAgent node_attestor_type=k8s_psat request_id=5b4d5258-dfaf-4186-9b66-6a1d37daa405 service=agent.v1.Agent subsystem_name=api
$ kubectl -n spire exec spire-server-0 -- /opt/spire/bin/spire-server agent list
Found 1 attested agent:

SPIFFE ID         : spiffe://switchyard.lab/spire/agent/k8s_psat/blueprint-delivery/3b2be118-05d4-4b50-8afb-fd34a649186a
Attestation type  : k8s_psat
Expiration time   : 2026-12-10 00:41:39 +0000 UTC
Serial number     : 79371622208647861165267832849243346747
Can re-attest     : true
Agent version     : 1.16.0

$ kubectl get node blueprint-delivery-control-plane -o jsonpath="{.metadata.uid}{\"\n\"}"
3b2be118-05d4-4b50-8afb-fd34a649186a
~~~

- The agent started with no SVID of its own, so it attested: it sent its projected token. The server reviewed the token with the API server, checked it belonged to `spire:spire-agent`, and issued the agent its own SVID.
- The agent's SPIFFE ID ends in your **node's UID**, the ID Kubernetes gave the Node object (the last command), so it names one specific node.
- `Expiration time`: the agent's own SVID also lasts five minutes, and it renews it the same way.

The server published its CA certificate for the agent to trust:

~~~text
$ kubectl -n spire get configmap spire-bundle -o jsonpath="{.data.bundle\.crt}" | openssl x509 -noout -subject -dates -ext basicConstraints,subjectAltName
subject=C = US, O = SPIFFE, serialNumber = 48958832914578420510446688648376320770
notBefore=Dec 10 00:36:26 2026 GMT
notAfter=Dec 11 00:36:36 2026 GMT
X509v3 Basic Constraints: critical
    CA:TRUE
X509v3 Subject Alternative Name: 
    URI:spiffe://switchyard.lab
~~~

A CA (`CA:TRUE`) named `spiffe://switchyard.lab`, the root of the whole trust domain, valid for one day. Note its serial: every SVID in this lesson chains to it.

### Step 3: Say who gets which identity

An agent hands out nothing yet: there are no entries. Create `ops/spire-entries.sh`:

<!-- file: ops/spire-entries.sh -->
~~~bash
#!/usr/bin/env bash
# Tell the SPIRE server which workloads in NAMESPACE get which SPIFFE ID.
# Safe to run again: an entry that already exists is reported, not an error.
set -euo pipefail
ns=$1
td=spiffe://switchyard.lab
node=$td/node/kind
register() {
  local out
  if out=$(kubectl -n spire exec spire-server-0 -- /opt/spire/bin/spire-server entry create "$@" 2>&1); then
    grep '^SPIFFE ID' <<<"$out"
  elif grep -q AlreadyExists <<<"$out"; then
    grep '^SPIFFE ID' <<<"$out" | sed 's/$/   (already registered)/'
  else
    printf '%s\n' "$out" >&2
    return 1
  fi
}
# Every agent this cluster's node attestor vouches for is one parent.
register -node -spiffeID "$node" -selector k8s_psat:cluster:blueprint-delivery
register -parentID "$node" -spiffeID "$td/metadata/gateway" \
  -selector "k8s:ns:$ns" -selector k8s:sa:metadata -selector k8s:container-name:gateway
for i in 0 1 2; do
  register -parentID "$node" -spiffeID "$td/metadata/peer/$((i + 1))" \
    -selector "k8s:ns:$ns" -selector k8s:sa:metadata \
    -selector "k8s:pod-name:metadata-$i" -selector k8s:container-name:peer-bridge
done
for role in reader writer; do
  register -parentID "$node" -spiffeID "$td/client/$role" \
    -selector "k8s:ns:$ns" -selector "k8s:sa:metadata-$role"
done
~~~

- `register` runs `spire-server entry create` inside the server Pod. An entry that already exists comes back as `AlreadyExists`; the script reports it, so you can run it again safely.
- The first entry is a **node alias**: `spiffe://switchyard.lab/node/kind` stands for every agent the `k8s_psat` attestor vouched for in the cluster `blueprint-delivery`. Every other entry names it as its **parent**, meaning "any agent in this cluster may hand this out", without naming a node's UID.
- The gateway: namespace, service account `metadata`, and container `gateway`. All three must match. The peer bridge, in the same Pod, doesn't match it.
- Each voter's bridge also needs its **Pod name**: only the container `peer-bridge` in the Pod `metadata-1` gets `peer/2`. That's the StatefulSet's stable name from the Kubernetes unit's lesson 04, now checked by the agent instead of trusted from an environment variable.
- The clients are identified by service account alone: `metadata-reader` and `metadata-writer`.

~~~text
$ bash ops/spire-entries.sh delivery-steps
SPIFFE ID               : spiffe://switchyard.lab/node/kind
SPIFFE ID               : spiffe://switchyard.lab/metadata/gateway
SPIFFE ID               : spiffe://switchyard.lab/metadata/peer/1
SPIFFE ID               : spiffe://switchyard.lab/metadata/peer/2
SPIFFE ID               : spiffe://switchyard.lab/metadata/peer/3
SPIFFE ID               : spiffe://switchyard.lab/client/reader
SPIFFE ID               : spiffe://switchyard.lab/client/writer
$ kubectl -n spire exec spire-server-0 -- /opt/spire/bin/spire-server entry show -spiffeID spiffe://switchyard.lab/metadata/peer/2
Found 1 entry
Entry ID                : 73ec037f-a1f7-4421-907f-202471c2d2de
SPIFFE ID               : spiffe://switchyard.lab/metadata/peer/2
Parent ID               : spiffe://switchyard.lab/node/kind
Revision                : 0
X509-SVID TTL           : default
JWT-SVID TTL            : default
Selector                : k8s:container-name:peer-bridge
Selector                : k8s:ns:delivery-steps
Selector                : k8s:pod-name:metadata-1
Selector                : k8s:sa:metadata

$ bash ops/spire-entries.sh delivery-steps | head -2
SPIFFE ID               : spiffe://switchyard.lab/node/kind   (already registered)
SPIFFE ID               : spiffe://switchyard.lab/metadata/gateway   (already registered)
~~~

The second run shows the script is safe to repeat. The selectors of `peer/2` are exactly the facts that make a process voter 2.

### Step 4: The gateway asks for its certificate on every handshake

Core 08's gateway loads its certificate, key and CA from files once, at startup. A file-based certificate that rotates would need a restart, or code that watches the files. With SPIRE there are no files. The program holds a **source**, `workloadapi.X509Source` from the SPIFFE Go library, which streams SVIDs and bundles from the agent and always has the current ones.

Create `core/internal/edge/spiffe.go`:

<!-- file: core/internal/edge/spiffe.go -->
~~~go
package edge

import (
	"crypto/tls"
	"crypto/x509"

	"github.com/spiffe/go-spiffe/v2/bundle/x509bundle"
	"github.com/spiffe/go-spiffe/v2/svid/x509svid"
)

// Source is what the SPIRE agent hands a workload: its current SVID and the
// trust bundles. workloadapi.X509Source keeps both up to date; tests use a fake.
type Source interface {
	x509svid.Source
	x509bundle.Source
}

// SPIFFEServerConfig requires a client certificate that chains to the trust
// bundle of the gateway's own trust domain. It reads the source on every
// handshake, so a rotated SVID or bundle is used without a restart, and it
// leaves verification to Go, so Principal still sees a verified chain.
func SPIFFEServerConfig(source Source) *tls.Config {
	base := &tls.Config{MinVersion: tls.VersionTLS13}
	base.GetConfigForClient = func(*tls.ClientHelloInfo) (*tls.Config, error) {
		svid, err := source.GetX509SVID()
		if err != nil {
			return nil, err
		}
		bundle, err := source.GetX509BundleForTrustDomain(svid.ID.TrustDomain())
		if err != nil {
			return nil, err
		}
		roots := x509.NewCertPool()
		for _, authority := range bundle.X509Authorities() {
			roots.AddCert(authority)
		}
		chain := make([][]byte, len(svid.Certificates))
		for i, cert := range svid.Certificates {
			chain[i] = cert.Raw
		}
		return &tls.Config{
			MinVersion:   tls.VersionTLS13,
			Certificates: []tls.Certificate{{Certificate: chain, PrivateKey: svid.PrivateKey, Leaf: svid.Certificates[0]}},
			ClientAuth:   tls.RequireAndVerifyClientCert,
			ClientCAs:    roots,
		}, nil
	}
	return base
}
~~~

- `Source` is the two methods the gateway needs: the current SVID, and the bundle for a trust domain. The real `X509Source` has both; a test can fake them.
- `GetConfigForClient` runs at the start of **every** TLS handshake and returns the configuration for that one connection, built from whatever the source holds right now. A connection after a rotation gets the new certificate; nothing restarts.
- The certificate it presents is the SVID's chain and key. The clients it accepts are those whose certificate chains to the bundle of the gateway's own trust domain.
- `ClientAuth: tls.RequireAndVerifyClientCert` is Core 08's setting: **Go** verifies the client's chain. That matters. Core 08's `Principal` reads the identity from `VerifiedChains`, which Go fills in only when it did the verifying. The "Break it" shows what happens otherwise.

The policy needs to know the new names. In `core/internal/edge/policy.go`, change:

<!-- edit: core/internal/edge/policy.go -->
~~~go
	case "urn:switchyard:reader":
		return operation == "get"
	case "urn:switchyard:writer":
~~~

to:

~~~go
	case "urn:switchyard:reader", "spiffe://switchyard.lab/client/reader":
		return operation == "get"
	case "urn:switchyard:writer", "spiffe://switchyard.lab/client/writer":
~~~

Both names stay valid, so Core 08's own tests and certificates still work. And in `core/internal/edge/policy_test.go`, check both:

<!-- edit: core/internal/edge/policy_test.go -->
~~~go
		if got := allowed("urn:switchyard:"+x.role, x.operation); got != x.want {
			t.Errorf("%s %s = %t; want %t", x.role, x.operation, got, x.want)
		}
~~~

to:

~~~go
		for _, identity := range []string{"urn:switchyard:" + x.role, "spiffe://switchyard.lab/client/" + x.role} {
			if got := allowed(identity, x.operation); got != x.want {
				t.Errorf("%s %s = %t; want %t", identity, x.operation, got, x.want)
			}
		}
~~~

Now the command. In `core/cmd/ship-gateway/main.go`, add `fmt` to the imports:

<!-- edit: core/cmd/ship-gateway/main.go -->
~~~go
	"flag"
	"io"
~~~

to:

~~~go
	"flag"
	"fmt"
	"io"
~~~

and the SPIFFE packages:

<!-- edit: core/cmd/ship-gateway/main.go -->
~~~go
	"time"

	"switchyard/metad/internal/edge"
)
~~~

to:

~~~go
	"time"

	"github.com/spiffe/go-spiffe/v2/spiffeid"
	"github.com/spiffe/go-spiffe/v2/svid/x509svid"
	"github.com/spiffe/go-spiffe/v2/workloadapi"

	"switchyard/metad/internal/edge"
)
~~~

Two new flags choose the identity mode:

<!-- edit: core/cmd/ship-gateway/main.go -->
~~~go
	key := flag.String("key", "", "gateway private key PEM")
	flag.Parse()

	if err := edge.CheckSocketPath(*upstream); err != nil {
		return err
	}
	cfg, err := edge.TLSConfig(*ca, *cert, *key, true)
	if err != nil {
		return err
	}
~~~

to:

~~~go
	key := flag.String("key", "", "gateway private key PEM")
	spiffeSocket := flag.String("spiffe-socket", "", "Workload API socket; replaces -ca, -cert and -key")
	spiffeID := flag.String("spiffe-id", "", "the one SPIFFE ID to serve as, with -spiffe-socket")
	flag.Parse()

	if err := edge.CheckSocketPath(*upstream); err != nil {
		return err
	}
	var cfg *tls.Config
	var err error
	if *spiffeSocket != "" {
		cfg, err = spiffeConfig(*spiffeSocket, *spiffeID)
	} else {
		cfg, err = edge.TLSConfig(*ca, *cert, *key, true)
	}
	if err != nil {
		return err
	}
~~~

And the function that connects to the agent, just above `main`:

<!-- edit: core/cmd/ship-gateway/main.go -->
~~~go
func main() {
~~~

to:

~~~go
// spiffeConfig connects to the SPIRE agent and waits up to 30 s for this
// workload's first SVID. It serves only as want, even if the agent hands the
// gateway other SVIDs too. The source keeps the SVID fresh in the background;
// a goroutine logs each new one, so rotation is visible in the logs.
func spiffeConfig(socket, want string) (*tls.Config, error) {
	id, err := spiffeid.FromString(want)
	if err != nil {
		return nil, fmt.Errorf("-spiffe-id: %w", err)
	}
	pick := func(svids []*x509svid.SVID) *x509svid.SVID {
		for _, svid := range svids {
			if svid.ID == id {
				return svid
			}
		}
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	source, err := workloadapi.NewX509Source(ctx, workloadapi.WithClientOptions(workloadapi.WithAddr("unix://"+socket)),
		workloadapi.WithDefaultX509SVIDPicker(pick))
	if err != nil {
		return nil, fmt.Errorf("no SVID from %s: %w", socket, err)
	}
	if _, err := source.GetX509SVID(); err != nil {
		source.Close()
		return nil, fmt.Errorf("no SVID with ID %s: %w", id, err)
	}
	go func() {
		for {
			if svid, err := source.GetX509SVID(); err == nil {
				leaf := svid.Certificates[0]
				log.Printf("svid id=%s serial=%x expires=%s", svid.ID, leaf.SerialNumber, leaf.NotAfter.Format(time.RFC3339))
			}
			<-source.Updated()
		}
	}()
	return edge.SPIFFEServerConfig(source), nil
}

func main() {
~~~

- `NewX509Source` connects to the socket and blocks until the agent sends this workload its first update, or 30 seconds pass. A workload with no entry gets `PermissionDenied` from the agent; the library keeps retrying until the deadline, so a missing entry shows up as a startup error after 30 seconds.
- The agent sends **every** SVID whose entry matches the caller. The **picker** chooses the one with the ID the gateway was told to serve as, and the check right after refuses to start without it. Without a picker the library uses the first SVID in the update, and the "Break it" shows why that's dangerous.
- The goroutine logs the SVID now and again after every update (`Updated()`), so each rotation leaves a log line.

Fetch the library. `go get` pins the version; `go mod tidy` downloads what it needs in turn and records every checksum in `go.sum`:

~~~bash
(cd core && go get github.com/spiffe/go-spiffe/v2@v2.10.0 && go mod tidy)
~~~

<!-- run: (cd core && go get github.com/spiffe/go-spiffe/v2@v2.10.0 && go mod tidy) -->

It brings gRPC and Protocol Buffers with it: the Workload API is a gRPC service on the Unix socket.

### Step 5: Test it without a cluster

The tests play the SPIRE server's part with a throwaway CA, and the agent's part with a fake source whose SVID they can swap. Create `core/internal/edge/spiffe_test.go`:

<!-- file: core/internal/edge/spiffe_test.go -->
~~~go
package edge

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync"
	"testing"
	"time"

	"github.com/spiffe/go-spiffe/v2/bundle/x509bundle"
	"github.com/spiffe/go-spiffe/v2/spiffeid"
	"github.com/spiffe/go-spiffe/v2/spiffetls/tlsconfig"
	"github.com/spiffe/go-spiffe/v2/svid/x509svid"
)

var lab = spiffeid.RequireTrustDomainFromString("switchyard.lab")

// testCA stands in for the SPIRE server: it signs short SVIDs.
type testCA struct {
	cert   *x509.Certificate
	key    *ecdsa.PrivateKey
	serial int64
}

func newTestCA(t *testing.T) *testCA {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{
		SerialNumber: big.NewInt(1), IsCA: true, BasicConstraintsValid: true,
		KeyUsage:  x509.KeyUsageCertSign,
		NotBefore: time.Now().Add(-time.Minute), NotAfter: time.Now().Add(time.Hour),
		URIs: []*url.URL{lab.ID().URL()},
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	return &testCA{cert: cert, key: key, serial: 1}
}

func (ca *testCA) issue(t *testing.T, path string) *x509svid.SVID {
	t.Helper()
	ca.serial++
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	id := spiffeid.RequireFromPath(lab, path)
	template := &x509.Certificate{
		SerialNumber: big.NewInt(ca.serial),
		NotBefore:    time.Now().Add(-time.Minute), NotAfter: time.Now().Add(5 * time.Minute),
		KeyUsage:    x509.KeyUsageDigitalSignature,
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth, x509.ExtKeyUsageClientAuth},
		URIs:        []*url.URL{id.URL()},
	}
	der, err := x509.CreateCertificate(rand.Reader, template, ca.cert, &key.PublicKey, ca.key)
	if err != nil {
		t.Fatal(err)
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	return &x509svid.SVID{ID: id, Certificates: []*x509.Certificate{cert}, PrivateKey: key}
}

// fakeSource is what the Workload API would hand one workload.
type fakeSource struct {
	mu     sync.Mutex
	svid   *x509svid.SVID
	bundle *x509bundle.Bundle
}

func (ca *testCA) source(svid *x509svid.SVID) *fakeSource {
	return &fakeSource{svid: svid, bundle: x509bundle.FromX509Authorities(lab, []*x509.Certificate{ca.cert})}
}

func (s *fakeSource) GetX509SVID() (*x509svid.SVID, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.svid, nil
}

func (s *fakeSource) GetX509BundleForTrustDomain(td spiffeid.TrustDomain) (*x509bundle.Bundle, error) {
	return s.bundle.GetX509BundleForTrustDomain(td)
}

func (s *fakeSource) rotate(svid *x509svid.SVID) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.svid = svid
}

// spiffeServer echoes the caller's principal. Like the gateway, it wraps its
// listener in TLS with the SPIFFE configuration, and returns its URL.
func spiffeServer(t *testing.T, source Source) string {
	t.Helper()
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, Principal(r.TLS))
	}))
	server.Listener = tls.NewListener(server.Listener, SPIFFEServerConfig(source))
	server.Start()
	t.Cleanup(server.Close)
	return "https://" + server.Listener.Addr().String()
}

// call makes one request on a fresh connection, as the client source, and
// returns the principal the server saw and the serial of the server's SVID.
func call(t *testing.T, url string, client *fakeSource) (string, int64, error) {
	t.Helper()
	gateway := spiffeid.RequireFromPath(lab, "/metadata/gateway")
	transport := &http.Transport{TLSClientConfig: tlsconfig.MTLSClientConfig(client, client, tlsconfig.AuthorizeID(gateway))}
	defer transport.CloseIdleConnections()
	res, err := (&http.Client{Transport: transport, Timeout: 2 * time.Second}).Get(url)
	if err != nil {
		return "", 0, err
	}
	defer res.Body.Close()
	body, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatal(err)
	}
	return string(body), res.TLS.PeerCertificates[0].SerialNumber.Int64(), nil
}

func TestSPIFFEPrincipalIsTheVerifiedID(t *testing.T) {
	ca := newTestCA(t)
	server := spiffeServer(t, ca.source(ca.issue(t, "/metadata/gateway")))
	got, _, err := call(t, server, ca.source(ca.issue(t, "/client/reader")))
	if err != nil {
		t.Fatal(err)
	}
	if got != "spiffe://switchyard.lab/client/reader" {
		t.Fatalf("principal = %q", got)
	}
}

func TestSPIFFERotationNeedsNoRestart(t *testing.T) {
	ca := newTestCA(t)
	gateway := ca.source(ca.issue(t, "/metadata/gateway"))
	server := spiffeServer(t, gateway)
	client := ca.source(ca.issue(t, "/client/writer"))
	_, before, err := call(t, server, client)
	if err != nil {
		t.Fatal(err)
	}
	gateway.rotate(ca.issue(t, "/metadata/gateway"))
	client.rotate(ca.issue(t, "/client/writer"))
	got, after, err := call(t, server, client)
	if err != nil {
		t.Fatal(err)
	}
	if after == before || got != "spiffe://switchyard.lab/client/writer" {
		t.Fatalf("serial %d → %d, principal %q", before, after, got)
	}
	t.Logf("gateway serial %d → %d, same server", before, after)
}

func TestSPIFFERefusesAnotherAuthority(t *testing.T) {
	ca, other := newTestCA(t), newTestCA(t)
	server := spiffeServer(t, ca.source(ca.issue(t, "/metadata/gateway")))
	// Same trust domain name, same path, different signing key.
	forged := other.issue(t, "/client/writer")
	client := ca.source(forged)
	if _, _, err := call(t, server, client); err == nil {
		t.Fatal("accepted an SVID from another authority")
	}
}
~~~

- `testCA.issue` makes an SVID the way SPIRE does: one URI SAN, the SPIFFE ID, usable for both TLS server and client authentication.
- `spiffeServer` wraps a listener in `SPIFFEServerConfig`, exactly as the gateway does, and answers with `Principal(r.TLS)`, the identity the policy would see.
- `call` is a client the way the next step's client works: it presents its own SVID and accepts only a server with the ID `…/metadata/gateway` (`tlsconfig.AuthorizeID`). It uses a fresh connection each time, so every call is a new handshake.
- `TestSPIFFERotationNeedsNoRestart` swaps both SVIDs between two calls to the same running server and requires the server's certificate serial to change.
- `TestSPIFFERefusesAnotherAuthority` makes an SVID with the **right** name, `spiffe://switchyard.lab/client/writer`, signed by a **different** CA. A name means nothing unless it chains to the bundle.

<!-- run: (cd core && go vet ./internal/edge ./cmd/ship-gateway && go test -race -count=1 -v -run "SPIFFE|Policy" ./internal/edge) -->

~~~text
$ (cd core && go vet ./internal/edge ./cmd/ship-gateway && go test -race -count=1 -v -run "SPIFFE|Policy" ./internal/edge)
=== RUN   TestPolicy
--- PASS: TestPolicy (0.00s)
=== RUN   TestSPIFFEPrincipalIsTheVerifiedID
--- PASS: TestSPIFFEPrincipalIsTheVerifiedID (0.03s)
=== RUN   TestSPIFFERotationNeedsNoRestart
    spiffe_test.go:171: gateway serial 2 → 4, same server
--- PASS: TestSPIFFERotationNeedsNoRestart (0.04s)
=== RUN   TestSPIFFERefusesAnotherAuthority
2026/12/09 16:37:09 http: TLS handshake error from 127.0.0.1:58656: tls: failed to verify certificate: x509: certificate signed by unknown authority (possibly because of "x509: ECDSA verification failure" while trying to verify candidate authority certificate "serial:1")
--- PASS: TestSPIFFERefusesAnotherAuthority (0.02s)
PASS
ok  	switchyard/metad/internal/edge	1.125s
~~~

The handshake error is the server's log of the refused forgery: `certificate signed by unknown authority`, checked by Go against the bundle.

### Step 6: The bridge and a client

The voters' bridge and a new in-cluster client live in the `delivery` module, which can't import `core`'s internal packages. Create `delivery/internal/svid/svid.go` with the same pieces, plus the client side:

<!-- file: delivery/internal/svid/svid.go -->
~~~go
// Package svid gives this module's programs their identity from the SPIRE
// agent, through the SPIFFE Workload API.
package svid

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"log"
	"time"

	"github.com/spiffe/go-spiffe/v2/bundle/x509bundle"
	"github.com/spiffe/go-spiffe/v2/spiffeid"
	"github.com/spiffe/go-spiffe/v2/spiffetls/tlsconfig"
	"github.com/spiffe/go-spiffe/v2/svid/x509svid"
	"github.com/spiffe/go-spiffe/v2/workloadapi"
)

// Source is a workload's current SVID and trust bundles.
type Source interface {
	x509svid.Source
	x509bundle.Source
}

// Open connects to the agent's socket and waits up to 30 s for the first
// SVID. With want set, it uses only the SVID with that ID, even if the agent
// hands this workload others too, and fails if there is none. The returned
// source keeps the SVID fresh until the program exits, and logs each new one.
func Open(socket string, want spiffeid.ID) (*workloadapi.X509Source, error) {
	options := []workloadapi.X509SourceOption{workloadapi.WithClientOptions(workloadapi.WithAddr("unix://" + socket))}
	if !want.IsZero() {
		options = append(options, workloadapi.WithDefaultX509SVIDPicker(func(svids []*x509svid.SVID) *x509svid.SVID {
			for _, svid := range svids {
				if svid.ID == want {
					return svid
				}
			}
			return nil
		}))
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	source, err := workloadapi.NewX509Source(ctx, options...)
	if err != nil {
		return nil, fmt.Errorf("no SVID from %s: %w", socket, err)
	}
	if _, err := source.GetX509SVID(); err != nil {
		source.Close()
		return nil, fmt.Errorf("no SVID with ID %s: %w", want, err)
	}
	go func() {
		for {
			if svid, err := source.GetX509SVID(); err == nil {
				leaf := svid.Certificates[0]
				log.Printf("svid id=%s serial=%x expires=%s", svid.ID, leaf.SerialNumber, leaf.NotAfter.Format(time.RFC3339))
			}
			<-source.Updated()
		}
	}()
	return source, nil
}

// ServerConfig is the gateway's SPIFFEServerConfig: a verified client
// certificate from this trust domain, read from the source on every handshake.
func ServerConfig(source Source) *tls.Config {
	base := &tls.Config{MinVersion: tls.VersionTLS13}
	base.GetConfigForClient = func(*tls.ClientHelloInfo) (*tls.Config, error) {
		svid, err := source.GetX509SVID()
		if err != nil {
			return nil, err
		}
		bundle, err := source.GetX509BundleForTrustDomain(svid.ID.TrustDomain())
		if err != nil {
			return nil, err
		}
		roots := x509.NewCertPool()
		for _, authority := range bundle.X509Authorities() {
			roots.AddCert(authority)
		}
		chain := make([][]byte, len(svid.Certificates))
		for i, cert := range svid.Certificates {
			chain[i] = cert.Raw
		}
		return &tls.Config{
			MinVersion:   tls.VersionTLS13,
			Certificates: []tls.Certificate{{Certificate: chain, PrivateKey: svid.PrivateKey, Leaf: svid.Certificates[0]}},
			ClientAuth:   tls.RequireAndVerifyClientCert,
			ClientCAs:    roots,
		}, nil
	}
	return base
}

// ClientConfig presents this workload's SVID and accepts only a server whose
// SVID carries exactly the ID server. No DNS name is checked: the ID is the
// name.
func ClientConfig(source Source, server spiffeid.ID) *tls.Config {
	cfg := tlsconfig.MTLSClientConfig(source, source, tlsconfig.AuthorizeID(server))
	cfg.MinVersion = tls.VersionTLS13
	return cfg
}
~~~

- `Open` is the gateway's `spiffeConfig` without the TLS: the source, the picker when there's an ID to insist on, the startup check, and the rotation log.
- `ServerConfig` is `SPIFFEServerConfig`, line for line.
- `ClientConfig` uses the library's client configuration: present our SVID, verify the server's chain against the bundle, and accept it only if its SPIFFE ID is exactly `server`. The library checks the ID itself and turns off Go's DNS name check, because an SVID carries no DNS name. Unlike the server side, the client needs nothing from `VerifiedChains` afterwards, so the library's version is the right one here.

Now the bridge. In `delivery/cmd/peer-bridge/main.go`, add the imports:

<!-- edit: delivery/cmd/peer-bridge/main.go -->
~~~go
	"time"
)
~~~

to:

~~~go
	"time"

	"github.com/spiffe/go-spiffe/v2/spiffeid"

	"switchyard/delivery/internal/svid"
)
~~~

A voter's name depends on who issued its certificate:

<!-- edit: delivery/cmd/peer-bridge/main.go -->
~~~go
func identity(id int) string { return fmt.Sprintf("urn:switchyard:peer:%d", id) }
~~~

to:

~~~go
// peerName prefixes a voter's ID in its certificate: a URN in lesson 04's
// hand-issued certificates, a SPIFFE ID in the SVIDs SPIRE issues.
var peerName = "urn:switchyard:peer:"

func identity(id int) string { return fmt.Sprintf("%s%d", peerName, id) }
~~~

The flag:

<!-- edit: delivery/cmd/peer-bridge/main.go -->
~~~go
	addr := flag.String("listen", ":9443", "peer TLS listener")
	flag.Parse()
~~~

to:

~~~go
	addr := flag.String("listen", ":9443", "peer TLS listener")
	spiffeSocket := flag.String("spiffe-socket", "", "Workload API socket; replaces -ca, -cert and -key")
	flag.Parse()
~~~

The TLS setup. With SPIRE, the caller needs a **different** configuration for each destination, because each one must present a different ID:

<!-- edit: delivery/cmd/peer-bridge/main.go -->
~~~go
	serverTLS, clientTLS, err := tlsConfigs(*ca, *cert, *key)
	if err != nil {
		log.Fatal(err)
	}
~~~

to:

~~~go
	var serverTLS *tls.Config
	var callerTLS func(peer int) *tls.Config
	if *spiffeSocket != "" {
		peerName = "spiffe://switchyard.lab/metadata/peer/"
		source, err := svid.Open(*spiffeSocket, spiffeid.RequireFromString(identity(*id)))
		if err != nil {
			log.Fatal(err)
		}
		serverTLS = svid.ServerConfig(source)
		callerTLS = func(peer int) *tls.Config {
			return svid.ClientConfig(source, spiffeid.RequireFromString(identity(peer)))
		}
	} else {
		server, caller, err := tlsConfigs(*ca, *cert, *key)
		if err != nil {
			log.Fatal(err)
		}
		serverTLS = server
		callerTLS = func(int) *tls.Config { return caller }
	}
~~~

And one HTTP client per destination, inside the loop:

<!-- edit: delivery/cmd/peer-bridge/main.go -->
~~~go
	caller := client(&http.Transport{TLSClientConfig: clientTLS, MaxIdleConnsPerHost: 2})
	for offset, host := range dns {
		dst := offset + 1
		if dst == *id {
			continue
		}
~~~

to:

~~~go
	for offset, host := range dns {
		dst := offset + 1
		if dst == *id {
			continue
		}
		caller := client(&http.Transport{TLSClientConfig: callerTLS(dst), MaxIdleConnsPerHost: 2})
~~~

- In SPIRE mode, voter 2 asks the agent for `…/metadata/peer/2` and nothing else.
- When it relays to voter 3, it accepts only a server presenting `…/metadata/peer/3`. Before, it checked the DNS name `metadata-2.metadata…` in voter 3's certificate; now it checks the identity itself.
- `verified`, the check on incoming messages, is unchanged: the sender's verified certificate must carry exactly `identity(From)`. Only the prefix moved.

Test the bridge with SVIDs. Create `delivery/cmd/peer-bridge/spiffe_test.go`:

<!-- file: delivery/cmd/peer-bridge/spiffe_test.go -->
~~~go
package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/spiffe/go-spiffe/v2/bundle/x509bundle"
	"github.com/spiffe/go-spiffe/v2/spiffeid"
	"github.com/spiffe/go-spiffe/v2/svid/x509svid"

	"switchyard/delivery/internal/svid"
)

var lab = spiffeid.RequireTrustDomainFromString("switchyard.lab")

// source is a fixed SVID and bundle, standing in for the SPIRE agent.
type source struct {
	svid   *x509svid.SVID
	bundle *x509bundle.Bundle
}

func (s source) GetX509SVID() (*x509svid.SVID, error) { return s.svid, nil }
func (s source) GetX509BundleForTrustDomain(td spiffeid.TrustDomain) (*x509bundle.Bundle, error) {
	return s.bundle.GetX509BundleForTrustDomain(td)
}

// authority stands in for the SPIRE server and returns an issue function.
func authority(t *testing.T) func(path string) source {
	t.Helper()
	caKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{SerialNumber: big.NewInt(1), IsCA: true, BasicConstraintsValid: true,
		KeyUsage: x509.KeyUsageCertSign, NotBefore: time.Now().Add(-time.Minute), NotAfter: time.Now().Add(time.Hour),
		URIs: []*url.URL{lab.ID().URL()}}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &caKey.PublicKey, caKey)
	if err != nil {
		t.Fatal(err)
	}
	ca, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	bundle := x509bundle.FromX509Authorities(lab, []*x509.Certificate{ca})
	serial := int64(1)
	return func(path string) source {
		serial++
		key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		id := spiffeid.RequireFromPath(lab, path)
		leaf := &x509.Certificate{SerialNumber: big.NewInt(serial),
			NotBefore: time.Now().Add(-time.Minute), NotAfter: time.Now().Add(5 * time.Minute),
			KeyUsage:    x509.KeyUsageDigitalSignature,
			ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth, x509.ExtKeyUsageClientAuth},
			URIs:        []*url.URL{id.URL()}}
		der, err := x509.CreateCertificate(rand.Reader, leaf, ca, &key.PublicKey, caKey)
		if err != nil {
			t.Fatal(err)
		}
		cert, err := x509.ParseCertificate(der)
		if err != nil {
			t.Fatal(err)
		}
		return source{&x509svid.SVID{ID: id, Certificates: []*x509.Certificate{cert}, PrivateKey: key}, bundle}
	}
}

func TestPeersOverSVIDs(t *testing.T) {
	saved := peerName
	peerName = "spiffe://switchyard.lab/metadata/peer/"
	t.Cleanup(func() { peerName = saved })
	issue := authority(t)
	up := &http.Client{Transport: fakeTransport(func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 204, Body: io.NopCloser(strings.NewReader(""))}, nil
	})}
	start := func(as string) string {
		s := httptest.NewUnstartedServer(relay(up, "http://local", 0, 2, true))
		s.Listener = tls.NewListener(s.Listener, svid.ServerConfig(issue(as)))
		s.Start()
		t.Cleanup(s.Close)
		return "https://" + s.Listener.Addr().String() + "/raft"
	}
	send := func(endpoint, as, want, body string) (int, error) {
		transport := &http.Transport{TLSClientConfig: svid.ClientConfig(issue(as), spiffeid.RequireFromString(want))}
		defer transport.CloseIdleConnections()
		res, err := (&http.Client{Transport: transport}).Post(endpoint, "application/json", strings.NewReader(body))
		if err != nil {
			return 0, err
		}
		res.Body.Close()
		return res.StatusCode, nil
	}
	voter2 := start("/metadata/peer/2")
	for _, c := range []struct {
		as, body string
		want     int
	}{
		{"/metadata/peer/1", `{"From":1,"To":2}`, 204},
		{"/metadata/peer/3", `{"From":1,"To":2}`, 403},
		{"/client/writer", `{"From":1,"To":2}`, 403},
	} {
		got, err := send(voter2, c.as, identity(2), c.body)
		if err != nil || got != c.want {
			t.Errorf("%s sending %s: %d, %v; want %d", c.as, c.body, got, err, c.want)
		}
	}
	impostor := start("/metadata/peer/3")
	if _, err := send(impostor, "/metadata/peer/1", identity(2), `{"From":1,"To":2}`); err == nil {
		t.Error("voter 1 sent to a server that isn't voter 2")
	} else {
		t.Logf("refused the wrong server: %v", err)
	}
}
~~~

- `authority` plays the SPIRE server again and returns an `issue` function.
- Voter 2's bridge accepts a message from voter 1 signed as voter 1 (204), and refuses one claiming to be from voter 1 but signed as voter 3 (403), or signed as a client (403).
- Last, a server presenting voter 3's SVID where voter 2 should be: voter 1's caller refuses to send at all.

Last, the client: one program that sends a command to each voter's gateway, as whatever identity its Pod has. `meta-client svid` prints that identity's certificate chain instead, so you can look at it. Create `delivery/cmd/meta-client/main.go`:

<!-- file: delivery/cmd/meta-client/main.go -->
~~~go
// meta-client sends one command to every voter's gateway, as whatever
// identity the SPIRE agent gives the Pod it runs in. "meta-client svid" prints
// that identity's certificate chain instead (never its private key).
package main

import (
	"encoding/json"
	"encoding/pem"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/spiffe/go-spiffe/v2/spiffeid"

	"switchyard/delivery/internal/svid"
)

func main() {
	socket := flag.String("socket", "/spiffe-workload-api/spire-agent.sock", "Workload API socket")
	gateway := flag.String("gateway", "spiffe://switchyard.lab/metadata/gateway", "the gateway's SPIFFE ID")
	hosts := flag.String("hosts", "metadata-0.metadata:8443,metadata-1.metadata:8443,metadata-2.metadata:8443", "gateways to try, in order")
	flag.Parse()
	if (flag.NArg() < 2 || flag.NArg() > 3) && flag.Arg(0) != "svid" {
		log.Fatal("usage: meta-client [flags] get|put KEY [VALUE], or meta-client svid")
	}
	id, err := spiffeid.FromString(*gateway)
	if err != nil {
		log.Fatal(err)
	}
	source, err := svid.Open(*socket, spiffeid.ID{})
	if err != nil {
		log.Fatal(err)
	}
	defer source.Close()
	if flag.Arg(0) == "svid" {
		current, err := source.GetX509SVID()
		if err != nil {
			log.Fatal(err)
		}
		for _, cert := range current.Certificates {
			pem.Encode(os.Stdout, &pem.Block{Type: "CERTIFICATE", Bytes: cert.Raw})
		}
		return
	}
	command, err := json.Marshal(struct {
		Op, Key string
		Value   string `json:",omitempty"`
	}{flag.Arg(0), flag.Arg(1), flag.Arg(2)})
	if err != nil {
		log.Fatal(err)
	}
	client := &http.Client{Timeout: 3 * time.Second, Transport: &http.Transport{TLSClientConfig: svid.ClientConfig(source, id)}}
	for _, host := range strings.Split(*hosts, ",") {
		name, _, _ := strings.Cut(host, ".")
		res, err := client.Post("https://"+host+"/command", "application/json", strings.NewReader(string(command)))
		if err != nil {
			fmt.Printf("%s → %v\n", name, err)
			continue
		}
		body, _ := io.ReadAll(io.LimitReader(res.Body, 4096))
		res.Body.Close()
		fmt.Printf("%s → %d %s\n", name, res.StatusCode, strings.TrimSpace(string(body)))
	}
}
~~~

- `svid.Open(..., spiffeid.ID{})` asks for no particular ID: a client takes whatever the platform says it is.
- It accepts only a gateway presenting `spiffe://switchyard.lab/metadata/gateway`.
- It prints only certificates, never `PrivateKey`. A key printed to a log is a key copied to wherever the log goes.

Fetch the library for this module too, and run the tests:

<!-- run: (cd delivery && go get github.com/spiffe/go-spiffe/v2@v2.10.0 && go mod tidy) -->

~~~bash
(cd delivery && go get github.com/spiffe/go-spiffe/v2@v2.10.0 && go mod tidy)
(cd delivery && go vet ./... && go test -race -count=1 -v -run Peers ./cmd/peer-bridge)
~~~

<!-- run: (cd delivery && go vet ./... && go test -race -count=1 -v -run Peers ./cmd/peer-bridge) -->

~~~text
$ (cd delivery && go vet ./... && go test -race -count=1 -v -run Peers ./cmd/peer-bridge)
=== RUN   TestPeersOverSVIDs
2026/12/09 16:37:12 http: TLS handshake error from 127.0.0.1:41944: remote error: tls: bad certificate
    spiffe_test.go:125: refused the wrong server: Post "https://127.0.0.1:46295/raft": unexpected ID "spiffe://switchyard.lab/metadata/peer/3"
--- PASS: TestPeersOverSVIDs (0.11s)
PASS
ok  	switchyard/delivery/cmd/peer-bridge	1.146s
~~~

`unexpected ID "spiffe://switchyard.lab/metadata/peer/3"`: the caller's own check, before a byte of the message was sent.

### Step 7: The chart and the scripts

The chart gets one switch, `metadata.identity`: `files` (the default, everything as the Kubernetes unit left it) or `spire`. In `chart/values.yaml`:

<!-- edit: chart/values.yaml -->
~~~yaml
  gatewaySecret: switchyard-gateway
~~~

to:

~~~yaml
  gatewaySecret: switchyard-gateway
  identity: files
~~~

In `chart/templates/metadata.yaml`, five changes. First, a shortcut and the three service accounts, at the top:

<!-- edit: chart/templates/metadata.yaml -->
~~~yaml
{{- if .Values.metadata.enabled }}
apiVersion: v1
kind: Service
~~~

to:

~~~yaml
{{- if .Values.metadata.enabled }}
{{- $spire := eq .Values.metadata.identity "spire" }}
{{- if $spire }}
{{- range list "metadata" "metadata-reader" "metadata-writer" }}
apiVersion: v1
kind: ServiceAccount
metadata: {name: {{ . }}}
automountServiceAccountToken: false
---
{{- end }}
{{- end }}
apiVersion: v1
kind: Service
~~~

The voters run as `metadata`:

<!-- edit: chart/templates/metadata.yaml -->
~~~yaml
    spec:
      automountServiceAccountToken: false
      securityContext: {{- include "delivery.podSecurity" . | nindent 8 }}
      initContainers:
~~~

to:

~~~yaml
    spec:
      {{- if $spire }}
      serviceAccountName: metadata
      {{- end }}
      automountServiceAccountToken: false
      securityContext: {{- include "delivery.podSecurity" . | nindent 8 }}
      initContainers:
~~~

The bridge gets the socket instead of the certificate files:

<!-- edit: chart/templates/metadata.yaml -->
~~~yaml
          exec /app/peer-bridge -id "$((i + 1))" -dir /run/meta/private \
            -routes "metadata-0.$domain,metadata-1.$domain,metadata-2.$domain" \
            -ca /peer/ca.crt -cert "/peer/$i.crt" -key "/peer/$i.key"
~~~

to:

~~~yaml
          exec /app/peer-bridge -id "$((i + 1))" -dir /run/meta/private \
            -routes "metadata-0.$domain,metadata-1.$domain,metadata-2.$domain" \
          {{- if $spire }}
            -spiffe-socket /spiffe-workload-api/spire-agent.sock
          {{- else }}
            -ca /peer/ca.crt -cert "/peer/$i.crt" -key "/peer/$i.key"
          {{- end }}
~~~

<!-- edit: chart/templates/metadata.yaml -->
~~~yaml
        volumeMounts:
        - {name: sockets, mountPath: /run/meta}
        - {name: peers, mountPath: /peer, readOnly: true}
~~~

to:

~~~yaml
        volumeMounts:
        - {name: sockets, mountPath: /run/meta}
        {{- if $spire }}
        - {name: spiffe, mountPath: /spiffe-workload-api, readOnly: true}
        {{- else }}
        - {name: peers, mountPath: /peer, readOnly: true}
        {{- end }}
~~~

So does the gateway, which no longer needs to copy a key into a private directory:

<!-- edit: chart/templates/metadata.yaml -->
~~~yaml
        - |
          umask 077
          dir=/run/meta/private
          cp /gateway/gateway.key "$dir/gateway.key"
          chmod 600 "$dir/gateway.key"
          exec /app/ship-gateway -listen :8443 -upstream "$dir/local.sock" \
            -ca /gateway/ca.crt -cert /gateway/gateway.crt -key "$dir/gateway.key"
~~~

to:

~~~yaml
        - |
          {{- if $spire }}
          exec /app/ship-gateway -listen :8443 -upstream /run/meta/private/local.sock \
            -spiffe-socket /spiffe-workload-api/spire-agent.sock -spiffe-id spiffe://switchyard.lab/metadata/gateway
          {{- else }}
          umask 077
          dir=/run/meta/private
          cp /gateway/gateway.key "$dir/gateway.key"
          chmod 600 "$dir/gateway.key"
          exec /app/ship-gateway -listen :8443 -upstream "$dir/local.sock" \
            -ca /gateway/ca.crt -cert /gateway/gateway.crt -key "$dir/gateway.key"
          {{- end }}
~~~

<!-- edit: chart/templates/metadata.yaml -->
~~~yaml
        volumeMounts:
        - {name: sockets, mountPath: /run/meta}
        - {name: gateway, mountPath: /gateway, readOnly: true}
~~~

to:

~~~yaml
        volumeMounts:
        - {name: sockets, mountPath: /run/meta}
        {{- if $spire }}
        - {name: spiffe, mountPath: /spiffe-workload-api, readOnly: true}
        {{- else }}
        - {name: gateway, mountPath: /gateway, readOnly: true}
        {{- end }}
~~~

And the volume itself replaces the two Secrets:

<!-- edit: chart/templates/metadata.yaml -->
~~~yaml
      volumes:
      - {name: sockets, emptyDir: {}}
      - name: peers
        secret: {secretName: {{ .Values.metadata.peerSecret }}, defaultMode: 288}
      - name: gateway
        secret: {secretName: {{ .Values.metadata.gatewaySecret }}, defaultMode: 288}
~~~

to:

~~~yaml
      volumes:
      - {name: sockets, emptyDir: {}}
      {{- if $spire }}
      - name: spiffe
        csi: {driver: csi.spiffe.io, readOnly: true}
      {{- else }}
      - name: peers
        secret: {secretName: {{ .Values.metadata.peerSecret }}, defaultMode: 288}
      - name: gateway
        secret: {secretName: {{ .Values.metadata.gatewaySecret }}, defaultMode: 288}
      {{- end }}
~~~

With `files`, the chart renders exactly what it did before, byte for byte, so the Kubernetes unit's gate is unaffected.

The network policy has let only voters reach the metadata Pods. Clients now run inside the cluster, so let Pods labelled `app=metadata-client` reach the gateway's port. In `chart/templates/policy.yaml`:

<!-- edit: chart/templates/policy.yaml -->
~~~yaml
    - podSelector: {matchLabels: {app: metadata}}
    ports: [{protocol: TCP, port: 9443}]
{{- end }}
~~~

to:

~~~yaml
    - podSelector: {matchLabels: {app: metadata}}
    ports: [{protocol: TCP, port: 9443}]
  {{- if eq .Values.metadata.identity "spire" }}
  - from:
    - podSelector: {matchLabels: {app: metadata-client}}
    ports: [{protocol: TCP, port: 8443}]
  {{- end }}
{{- end }}
~~~

Yes, that's a label, and anyone who can create a Pod can choose it. That's fine now: the network decides who may **connect**, and the SVID decides who may **act**.

Add the client to the image. In `ops/build-image.sh`:

<!-- edit: ops/build-image.sh -->
~~~bash
  metadata) entries+=(delivery:frontend core:metad core:ship-gateway delivery:peer-bridge) ;;
  full) entries+=(delivery:frontend core:metad core:ship-gateway delivery:peer-bridge delivery:scale-worker) ;;
~~~

to:

~~~bash
  metadata) entries+=(delivery:frontend core:metad core:ship-gateway delivery:peer-bridge delivery:meta-client) ;;
  full) entries+=(delivery:frontend core:metad core:ship-gateway delivery:peer-bridge delivery:scale-worker delivery:meta-client) ;;
~~~

And a script that runs the client once, in a Pod with a chosen service account, and prints what it said. Create `ops/meta-client.sh`:

<!-- file: ops/meta-client.sh -->
~~~bash
#!/usr/bin/env bash
# Run meta-client once, in a Pod with service account SA, and print its output:
#   bash ops/meta-client.sh NAMESPACE SA get|put KEY [VALUE]
set -euo pipefail
ns=$1 sa=$2
shift 2
image=$(kubectl -n "$ns" get statefulset metadata -o jsonpath='{.spec.template.spec.containers[0].image}')
pod=meta-client-$sa
args=$(printf '"%s", ' "$@")
kubectl -n "$ns" apply -f - >/dev/null <<YAML
apiVersion: v1
kind: Pod
metadata: {name: $pod, labels: {app: metadata-client}}
spec:
  serviceAccountName: $sa
  automountServiceAccountToken: false
  restartPolicy: Never
  securityContext: {runAsNonRoot: true, runAsUser: 65532, seccompProfile: {type: RuntimeDefault}}
  containers:
  - name: client
    image: $image
    imagePullPolicy: IfNotPresent
    securityContext: {allowPrivilegeEscalation: false, capabilities: {drop: [ALL]}}
    command: [/app/meta-client]
    args: [${args%, }]
    volumeMounts: [{name: spiffe, mountPath: /spiffe-workload-api, readOnly: true}]
  volumes:
  - name: spiffe
    csi: {driver: csi.spiffe.io, readOnly: true}
YAML
for _ in $(seq 60); do
  phase=$(kubectl -n "$ns" get pod "$pod" -o jsonpath='{.status.phase}')
  [[ $phase == Succeeded || $phase == Failed ]] && break
  sleep 1
done
kubectl -n "$ns" logs "$pod"
kubectl -n "$ns" delete pod "$pod" --wait=false >/dev/null
[[ $phase == Succeeded ]]
~~~

- It runs whatever image the voters run, so the client always matches them.
- The Pod meets the restricted profile, has no token and no Secret, and gets the agent's socket through the CSI driver like the voters.
- It waits for the Pod to finish either way, prints its log, deletes it, and fails if the client failed.

Check the chart renders both ways:

<!-- run: helm lint chart --set metadata.enabled=true,metadata.identity=spire,networkPolicy=true && helm template delivery chart -n delivery-steps --set metadata.enabled=true,metadata.identity=spire,networkPolicy=true >/dev/null -->
<!-- run: helm lint chart --set metadata.enabled=true,networkPolicy=true && bash -n ops/spire-entries.sh && bash -n ops/meta-client.sh -->

~~~text
$ helm lint chart --set metadata.enabled=true,metadata.identity=spire,networkPolicy=true
==> Linting chart
[INFO] Chart.yaml: icon is recommended

1 chart(s) linted, 0 chart(s) failed
$ helm template delivery chart -n delivery-steps --set metadata.enabled=true,metadata.identity=spire --show-only templates/metadata.yaml | grep -E "^kind:|serviceAccountName|spiffe|csi"
kind: PodDisruptionBudget
kind: ServiceAccount
kind: ServiceAccount
kind: ServiceAccount
kind: Service
kind: StatefulSet
      serviceAccountName: metadata
            -spiffe-socket /spiffe-workload-api/spire-agent.sock
        - {name: spiffe, mountPath: /spiffe-workload-api, readOnly: true}
            -spiffe-socket /spiffe-workload-api/spire-agent.sock -spiffe-id spiffe://switchyard.lab/metadata/gateway
        - {name: spiffe, mountPath: /spiffe-workload-api, readOnly: true}
      - name: spiffe
        csi: {driver: csi.spiffe.io, readOnly: true}
~~~

Three service accounts, the voters running as `metadata`, both containers pointed at the socket, and a `csi` volume where the Secrets were.

### Step 8: Deploy

Build the image, load it, and switch the release:

~~~text
$ bash ops/build-image.sh switchyard-delivery:identity full 2>&1 | tail -1
#7 DONE 0.1s
$ kind load docker-image --name blueprint-delivery switchyard-delivery:identity
Image: "switchyard-delivery:identity" with ID "sha256:0041fbdc785fb40c189350ee03d43c33c6486bbb390d8c3250e5dead5ad3feda" not yet present on node "blueprint-delivery-control-plane", loading...
$ helm upgrade delivery chart -n delivery-steps --reuse-values --set image=switchyard-delivery:identity,metadata.identity=spire | grep -E "STATUS|REVISION"
STATUS: deployed
REVISION: 34
$ kubectl -n delivery-steps rollout status statefulset/metadata --timeout=180s
Waiting for partitioned roll out to finish: 0 out of 3 new pods have been updated...
Waiting for 1 pods to be ready...
Waiting for 1 pods to be ready...
Waiting for 1 pods to be ready...
Waiting for partitioned roll out to finish: 1 out of 3 new pods have been updated...
Waiting for 1 pods to be ready...
Waiting for 1 pods to be ready...
Waiting for 1 pods to be ready...
Waiting for partitioned roll out to finish: 2 out of 3 new pods have been updated...
Waiting for 1 pods to be ready...
Waiting for 1 pods to be ready...
Waiting for 1 pods to be ready...
partitioned roll out complete: 3 new pods have been updated...
$ kubectl -n delivery-steps get pods -l app=metadata
NAME         READY   STATUS    RESTARTS   AGE
metadata-0   3/3     Running   0          3s
metadata-1   3/3     Running   0          7s
metadata-2   3/3     Running   0          13s
~~~

`--reuse-values` keeps everything else you set in the Kubernetes unit. The StatefulSet replaced the voters one at a time, from `metadata-2` down. Now ask each voter what it got, and whether they agree on a leader:

~~~text
$ for i in 0 1 2; do echo "--- metadata-$i"; kubectl -n delivery-steps logs metadata-$i -c gateway | grep svid; kubectl -n delivery-steps logs metadata-$i -c peer-bridge | grep svid; kubectl -n delivery-steps logs metadata-$i -c metad | grep elected; kubectl -n delivery-steps logs metadata-$i -c metad | tail -1; done
--- metadata-0
2026/12/10 00:38:13 svid id=spiffe://switchyard.lab/metadata/gateway serial=bfd11b119e5b6af38815ed18ce628572 expires=2026-12-10T00:42:03Z
2026/12/10 00:38:13 svid id=spiffe://switchyard.lab/metadata/peer/1 serial=bee512c67c9fe2f485a2c8662c86ddd6 expires=2026-12-10T00:42:03Z
applied peer=1 index=23 term=2615 digest=3eaf1601125e94677353a6b5dcacaf9810554193a4c0f74efae0901849560f75
--- metadata-1
2026/12/10 00:38:09 svid id=spiffe://switchyard.lab/metadata/gateway serial=bfd11b119e5b6af38815ed18ce628572 expires=2026-12-10T00:42:03Z
2026/12/10 00:38:09 svid id=spiffe://switchyard.lab/metadata/peer/2 serial=8f083e65787006f7fed21618b1ddbbd0 expires=2026-12-10T00:42:03Z
elected peer=2 term=2615
applied peer=2 index=23 term=2615 digest=3eaf1601125e94677353a6b5dcacaf9810554193a4c0f74efae0901849560f75
--- metadata-2
2026/12/10 00:38:04 svid id=spiffe://switchyard.lab/metadata/gateway serial=bfd11b119e5b6af38815ed18ce628572 expires=2026-12-10T00:42:03Z
2026/12/10 00:38:04 svid id=spiffe://switchyard.lab/metadata/peer/3 serial=86514b31611c34f63f1c4bb3e60fbfec expires=2026-12-10T00:42:03Z
applied peer=3 index=23 term=2615 digest=3eaf1601125e94677353a6b5dcacaf9810554193a4c0f74efae0901849560f75
~~~

- Each gateway logged `…/metadata/gateway` and each bridge its own `…/metadata/peer/N`, all expiring about five minutes after they were issued.
- All three gateways share **one** serial. The agent signs one SVID per entry and gives it to every workload that matches that entry on its node. A second node's agent would sign its own.
- A leader was elected, and every voter applied the same last entry. Look at the term: `2615`, where the Kubernetes unit's lessons left it in the teens. Every one of those terms was an election that failed while the certificates were expired. Your number will be different, and higher the longer your lab sat broken.

### Step 9: Call it as a writer and as a reader

~~~text
$ bash ops/meta-client.sh delivery-steps metadata-writer put release lesson-09
2026/12/10 00:38:42 svid id=spiffe://switchyard.lab/client/writer serial=5d361cc4047bc314e6fbcb860247da79 expires=2026-12-10T00:42:03Z
metadata-0 → 503 upstream unavailable
metadata-1 → 200 {"found":true,"value":"lesson-09"}
metadata-2 → 503 upstream unavailable
$ bash ops/meta-client.sh delivery-steps metadata-reader get release
2026/12/10 00:38:47 svid id=spiffe://switchyard.lab/client/reader serial=64913e5ff4d6d72c9f0ea6b48a01863c expires=2026-12-10T00:42:03Z
metadata-0 → 503 upstream unavailable
metadata-1 → 200 {"found":true,"value":"lesson-09"}
metadata-2 → 503 upstream unavailable
$ bash ops/meta-client.sh delivery-steps metadata-reader put release lesson-09
2026/12/10 00:38:52 svid id=spiffe://switchyard.lab/client/reader serial=64913e5ff4d6d72c9f0ea6b48a01863c expires=2026-12-10T00:42:03Z
metadata-0 → 403 command forbidden
metadata-1 → 403 command forbidden
metadata-2 → 403 command forbidden
~~~

- The writer's Pod got `…/client/writer` and wrote through the leader (`200`). The followers answered `503` as before: only the leader takes commands.
- The reader read the same value back.
- The reader's `put` was refused with `403` by every gateway: Core 08's policy, unchanged, applied to a SPIFFE ID.
- Neither client had a certificate file, a key file or a Secret. Each was a Pod with a service account, and that was enough.

### Step 10: Look behind the curtain

How did the agent know the second Pod was the reader? It logs every attestation:

~~~text
$ kubectl -n spire logs daemonset/spire-agent | grep -E "PID attested|Fetched X.509 SVID" | grep -B1 "client/reader" | tail -2
time="2026-12-10T00:38:51Z" level=debug msg="PID attested to have selectors" pid=41766 selectors="[type:\"k8s\" value:\"sa:metadata-reader\" type:\"k8s\" value:\"ns:delivery-steps\" type:\"k8s\" value:\"node-name:blueprint-delivery-control-plane\" type:\"k8s\" value:\"pod-uid:3fe0e43f-467e-4844-b5c5-f236ea80a8b3\" type:\"k8s\" value:\"pod-name:meta-client-metadata-reader\" type:\"k8s\" value:\"pod-image-count:1\" type:\"k8s\" value:\"pod-init-image-count:0\" type:\"k8s\" value:\"pod-image:docker.io/library/import-2026-12-10@sha256:3773197b68c51d90694d3f109be94089e2321fcdac768756360784b75815c78b\" type:\"k8s\" value:\"pod-image:docker.io/library/switchyard-delivery:identity\" type:\"k8s\" value:\"pod-label:app:metadata-client\" type:\"k8s\" value:\"container-name:client\" type:\"k8s\" value:\"container-image:docker.io/library/import-2026-12-10@sha256:3773197b68c51d90694d3f109be94089e2321fcdac768756360784b75815c78b\" type:\"k8s\" value:\"container-image:docker.io/library/switchyard-delivery:identity\"]" subsystem_name=workload_attestor
time="2026-12-10T00:38:51Z" level=debug msg="Fetched X.509 SVID" count=1 method=FetchX509SVID pid=41766 registered=true service=WorkloadAPI spiffe_id="spiffe://switchyard.lab/client/reader" subsystem_name=endpoints ttl=191.001213242
$ bash ops/meta-client.sh delivery-steps metadata-reader svid | openssl x509 -noout -serial -issuer -subject -dates -ext subjectAltName,extendedKeyUsage
serial=64913E5FF4D6D72C9F0EA6B48A01863C
issuer=C = US, O = SPIFFE, serialNumber = 48958832914578420510446688648376320770
subject=C = US, O = SPIRE
notBefore=Dec 10 00:36:53 2026 GMT
notAfter=Dec 10 00:42:03 2026 GMT
X509v3 Extended Key Usage: 
    TLS Web Server Authentication, TLS Web Client Authentication
X509v3 Subject Alternative Name: 
    URI:spiffe://switchyard.lab/client/reader
$ kubectl -n spire exec daemonset/spire-agent -- /opt/spire/bin/spire-agent api fetch x509 -socketPath /run/spire/sockets/spire-agent.sock
rpc error: code = PermissionDenied desc = no identity issued
command terminated with exit code 1
~~~

- `PID attested to have selectors`: the agent took the caller's process ID from the Unix socket connection itself (the kernel reports the peer of a Unix socket), found the container that process lives in, and asked the kubelet about its Pod. The result is every fact it could verify: namespace, service account, node, Pod UID and name, labels, container name, images. (`import-2026-12-10@sha256:…` is the name `kind load` gave the image while importing it.)
- `Fetched X.509 SVID … spiffe_id=…/client/reader`: the reader entry's selectors (`ns:delivery-steps` and `sa:metadata-reader`) were both in that list, so the agent returned its SVID, `ttl` seconds from expiring.
- `openssl` shows a certificate much like Core 08's `reader.crt`, with the identity in the URI SAN and both TLS purposes. The differences are the issuer, SPIRE's CA (the serial from step 2), and the lifetime. `notBefore` is when you ran `spire-entries.sh`, minutes before this Pod existed: the agent signs SVIDs for the entries it may serve before anyone asks.
- The last command asks the same agent, through the same socket, from **inside the agent's own Pod**. No entry matches that process, so: `PermissionDenied … no identity issued`. The question is the same; the asker is different.

### Step 11: Watch it rotate

Leave it for five minutes, then:

~~~text
$ kubectl -n delivery-steps logs metadata-0 -c gateway | grep svid
2026/12/10 00:38:13 svid id=spiffe://switchyard.lab/metadata/gateway serial=bfd11b119e5b6af38815ed18ce628572 expires=2026-12-10T00:42:03Z
2026/12/10 00:39:34 svid id=spiffe://switchyard.lab/metadata/gateway serial=946e02a66a97d1a22ba15f8686b5bb0 expires=2026-12-10T00:44:34Z
2026/12/10 00:41:51 svid id=spiffe://switchyard.lab/metadata/gateway serial=f27468edae1065bad601516f4ad73f39 expires=2026-12-10T00:46:51Z
$ kubectl -n delivery-steps get pods -l app=metadata -o custom-columns='NAME:.metadata.name,RESTARTS:.status.containerStatuses[*].restartCount,VOLUMES:.spec.volumes[*].name'
NAME         RESTARTS   VOLUMES
metadata-0   0,0,0      wal,sockets,spiffe
metadata-1   0,0,0      wal,sockets,spiffe
metadata-2   0,0,0      wal,sockets,spiffe
~~~

- Three SVIDs for the same gateway, with three serials, each issued about half way through the previous one's life.
- `RESTARTS` is `0` in every container. The new certificates went into service on the next handshake, through `GetConfigForClient`.
- The volumes are `wal`, `sockets` and `spiffe`. The `switchyard-gateway` and `switchyard-peers` Secrets still exist, but nothing mounts them any more. Lesson 10's review finds them.

Last, run the Kubernetes unit's offline gate: everything it checked must still hold.

<!-- run: bash "$BLUEPRINT_ROOT/3-tracks/shared-units/kubernetes-and-delivery/gate/run.sh" "$PWD" -->

~~~bash
bash "$blueprint/3-tracks/shared-units/kubernetes-and-delivery/gate/run.sh" "$PWD"
~~~

It ends with the same lines as in that unit's lesson 10. The chart in `files` mode, the delivery tests and the promotion check all still pass.

## Break it

**1. Use the library's server configuration.** go-spiffe has a ready-made `tlsconfig.MTLSServerConfig`. In `spiffe_test.go`, make the test server use it instead of yours:

~~~go
	server.Listener = tls.NewListener(server.Listener, tlsconfig.MTLSServerConfig(source, source, tlsconfig.AuthorizeMemberOf(lab)))
~~~

~~~text
$ (cd core && go test -count=1 -run SPIFFE ./internal/edge)
--- FAIL: TestSPIFFEPrincipalIsTheVerifiedID (0.01s)
    spiffe_test.go:149: principal = ""
--- FAIL: TestSPIFFERotationNeedsNoRestart (0.01s)
    spiffe_test.go:169: serial 2 → 4, principal ""
2026/12/09 16:37:19 http: TLS handshake error from 127.0.0.1:59806: x509svid: could not verify leaf certificate: x509: certificate signed by unknown authority (possibly because of "x509: ECDSA verification failure" while trying to verify candidate authority certificate "serial:1")
FAIL
FAIL	switchyard/metad/internal/edge	0.025s
FAIL
~~~

The handshakes succeed, the rotation still happens, and every principal is empty. The library verifies the client itself, in a `VerifyPeerCertificate` hook, and tells Go to accept any client certificate, so Go never fills in `VerifiedChains`. Core 08's `Principal` reads only verified chains, so every caller becomes nobody, and every command would get `403`. The refusal of the other CA still works. Nothing crashed and nothing was logged: only a test that checked the principal could see it. Put `SPIFFEServerConfig(source)` back.

**2. Register too broadly.** Suppose someone registers the writer by namespace alone, "everything in `delivery-steps` may write". First, a Pod with the namespace's `default` service account, which has no entry:

~~~text
$ bash ops/meta-client.sh delivery-steps default put release stolen
2026/12/10 00:43:29 no SVID from /spiffe-workload-api/spire-agent.sock: context deadline exceeded
$ kubectl -n spire logs daemonset/spire-agent --since=2m | grep "No identity issued" | tail -1
time="2026-12-10T00:43:28Z" level=error msg="No identity issued" method=FetchX509SVID pid=44828 registered=false service=WorkloadAPI subsystem_name=endpoints
~~~

The agent found no entry for that Pod (`No identity issued`), and the client gave up after 30 seconds. Now the broad entry, and the same Pod again:

~~~text
$ broad=$(kubectl -n spire exec spire-server-0 -- /opt/spire/bin/spire-server entry create -parentID spiffe://switchyard.lab/node/kind -spiffeID spiffe://switchyard.lab/client/writer -selector k8s:ns:delivery-steps | awk '/^Entry ID/ {print $4}')
$ bash ops/meta-client.sh delivery-steps default put release stolen
2026/12/10 00:43:42 svid id=spiffe://switchyard.lab/client/writer serial=628eb3f8cbdee40b5b493caf27c32865 expires=2026-12-10T00:48:41Z
metadata-0 → 503 upstream unavailable
metadata-1 → 200 {"found":true,"value":"stolen"}
metadata-2 → 503 upstream unavailable
$ kubectl -n delivery-steps logs metadata-0 -c gateway | grep svid | tail -1
2026/12/10 00:43:41 svid id=spiffe://switchyard.lab/metadata/gateway serial=f27468edae1065bad601516f4ad73f39 expires=2026-12-10T00:46:51Z
~~~

- The `default` service account is now the writer and changed `release`. Any Pod anyone creates in the namespace would be too.
- The broad entry also matches the gateway and bridge containers (they're in the namespace), so they now get two SVIDs each. The gateway's log shows the update arriving, and the serial it kept: its own, from before. It kept serving as itself only because of the picker. Without it, which SVID comes first depends on the agent's ordering, and the gateway could start presenting `client/writer` to its own clients, who refuse it, and the bridges the same to each other. The service would go down.

Delete it, and try again:

~~~text
$ kubectl -n spire exec spire-server-0 -- /opt/spire/bin/spire-server entry delete -entryID "$broad"
Deleted entry with ID: 958be789-3973-4f7a-badc-23bdf2ce5a15

Deleted 1 entries successfully
$ bash ops/meta-client.sh delivery-steps default put release stolen-again
2026/12/10 00:43:53 svid id=spiffe://switchyard.lab/client/writer serial=628eb3f8cbdee40b5b493caf27c32865 expires=2026-12-10T00:48:41Z
metadata-0 → 503 upstream unavailable
metadata-1 → 200 {"found":true,"value":"stolen-again"}
metadata-2 → 503 upstream unavailable
$ sleep 10
$ bash ops/meta-client.sh delivery-steps default put release stolen-again
2026/12/10 00:44:37 no SVID from /spiffe-workload-api/spire-agent.sock: context deadline exceeded
~~~

- Straight after the delete, the stranger was **still** the writer. The agent hadn't synced yet, and the SVID it had already issued stayed valid until its expiry. Deleting an entry stops new SVIDs; it doesn't revoke those already out. The short lifetime is the revocation: at most five minutes here.
- A few seconds later the agent had removed the entry, and the stranger got nothing.

Put the value back: `bash ops/meta-client.sh delivery-steps metadata-writer put release lesson-09`.

## Check it

1. Your lab's peer certificates expired and every Pod still showed `3/3 Running`. What would have told you sooner?
2. What does the agent check about a process before it hands it an SVID, and where does each fact come from?
3. Who can now become `spiffe://switchyard.lab/client/writer`?
4. Why does `SPIFFEServerConfig` build a new configuration on every handshake instead of once at startup?
5. Why does the gateway insist on one SPIFFE ID with a picker, while the client takes whatever it's given?
6. An SVID leaks. How long is it useful, and what does deleting its entry change?
7. All three gateways presented the same serial. Is one key shared by three Pods a weakness here?

<details>
<summary>Answers</summary>

1. A check of the service itself, not its Pods: an alert when no voter has been elected for a while, or a probe that commits a write. Readiness only checked that the ports accepted TCP, and they did. And an alert on certificate expiry, days before it happens; with SPIRE, on rotation failing instead.
2. The kernel gives it the caller's process ID with the Unix socket connection. The agent finds that process's container (it runs in the host's PID namespace to see it), and the kubelet tells it which Pod the container belongs to and that Pod's namespace, service account, name, labels and images. The agent itself was checked by the server, through a token the API server signed.
3. Any process in a Pod in `delivery-steps` with the service account `metadata-writer`, on a node whose agent is trusted. So, anyone who may create Pods in that namespace, because Kubernetes lets a Pod use any service account in its own namespace. The identity boundary is now RBAC on creating Pods there, which lesson 10 reviews.
4. So a rotated SVID or bundle is used from the next connection on, with no restart and no file watching. A configuration built once would keep presenting the first SVID after it expired.
5. A server's identity is fixed by design: the gateway must be the gateway. If a broad entry also matched it, presenting another identity would break its clients (or, worse, impersonate a client). A client's identity is whatever the platform decided its Pod is; it has no better information.
6. Until it expires: at most five minutes here. Deleting the entry stops the agent issuing new ones within seconds, but doesn't recall the one already out. That's why the lifetime is short, and why the policy should grant each identity as little as possible.
7. The three containers are equally trusted, run the same code and matched the same entry, so sharing one SVID gives none of them anything the others don't have. Voters are different: each needs its own ID, which is why their entries include the Pod name, and why each got its own serial.

</details>

This proves the metadata path now gets its identities from the platform: each voter and the gateway hold short-lived SVIDs chosen by what they are, they rotate without restarts, the policy works unchanged on SPIFFE IDs, and a workload with no entry gets nothing. It doesn't prove anything about who may create Pods in the namespace, which is now what an identity rests on, or which grants nobody uses. That's lesson 10.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `kind load` fails with `content digest sha256:… not found` for a SPIRE image | Docker kept only your platform's layers of a pulled image | Don't load the SPIRE images; the node pulls them itself |
| The agent logs `failed to attest` or `service account not allowed` | The server's `clusters` name or allow list doesn't match the agent's | Both must say `blueprint-delivery`, and the agent must run as `spire:spire-agent` |
| A metadata container exits with `no SVID from /spiffe-workload-api/spire-agent.sock: context deadline exceeded` | No entry matches it, or the agent isn't running on its node | `bash ops/spire-entries.sh delivery-steps`; `kubectl -n spire get pods` |
| `no SVID with ID spiffe://switchyard.lab/metadata/peer/N` | The Pod gets SVIDs, but not that one: an entry's selectors are wrong | `spire-server entry show -spiffeID …`; compare with the agent's `PID attested to have selectors` line |
| A Pod stays `ContainerCreating` with `driver name csi.spiffe.io not found` | The CSI driver isn't running | `kubectl apply -f ops/spire/csi.yaml` |
| A deleted Pod stays `Terminating`, or `Error` without being replaced | The CSI driver was removed while the Pod still had its volume, so the kubelet can't unmount it | Apply `ops/spire/csi.yaml` again until the Pod is gone. Remove SPIRE only after nothing uses it |
| After switching back to `identity=files`, `metadata-N` isn't recreated: `serviceaccount "metadata" not found` | The API server copies `serviceAccountName` into the old `serviceAccount` field, which Helm doesn't remove | `kubectl -n delivery-steps patch statefulset metadata --type=json -p='[{"op":"remove","path":"/spec/template/spec/serviceAccountName"},{"op":"remove","path":"/spec/template/spec/serviceAccount"}]'` |
| Every client command gets `403 command forbidden` | `Principal` sees no verified chain (Break it 1), or the policy doesn't list the SPIFFE names | Use `SPIFFEServerConfig`; check both `case` lines in `policy.go` |
| `unexpected ID "spiffe://switchyard.lab/client/writer"` from the client | The gateway presents the wrong SVID: no picker, and an entry too broad (Break it 2) | Pass `-spiffe-id`, and fix the entry |
| `meta-client.sh` times out with `Pending` | The image isn't on the node | `kind load docker-image --name blueprint-delivery switchyard-delivery:identity` |

Read more: [SPIFFE concepts](https://spiffe.io/docs/latest/spiffe-about/spiffe-concepts/), and SPIRE's [Kubernetes workload attestor](https://github.com/spiffe/spire/blob/main/doc/plugin_agent_workloadattestor_k8s.md) for the full list of selectors.
