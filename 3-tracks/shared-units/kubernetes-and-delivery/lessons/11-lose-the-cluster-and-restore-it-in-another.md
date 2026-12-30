# 11 Lose the cluster and restore it in another

> Shared unit: Kubernetes and delivery · Time: ~10 h · Builds on: 10

## The problem

Every failure in this unit so far happened *inside* the cluster. A Pod was deleted and its Deployment replaced it. A voter was replaced and found its log on its claim. A canary failed and the stable release kept serving. Kubernetes fixed each one because Kubernetes itself was still there.

Now take the cluster away. Your kind cluster is one Docker container, and everything this unit built lives inside it: the API server's record of every object, the images on the node, and the **data**. Look where the persistent volumes really are:

~~~text
$ kubectl get pv -o custom-columns=CLAIM:.spec.claimRef.name,PATH:.spec.hostPath.path,NODE:.spec.nodeAffinity.required.nodeSelectorTerms[0].matchExpressions[0].values[0]
CLAIM             PATH                                                                                                  NODE
wal-metadata-1    /var/local-path-provisioner/pvc-0e48ebde-a56a-4ea1-9fcb-e6491e15df92_delivery-steps_wal-metadata-1    blueprint-delivery-control-plane
wal-metadata-0    /var/local-path-provisioner/pvc-2660e4d0-56e9-4e45-91b9-02942dcca010_delivery-steps_wal-metadata-0    blueprint-delivery-control-plane
wal-metadata-2    /var/local-path-provisioner/pvc-a1b5753d-d774-4e46-b81b-37e415603dc5_delivery-steps_wal-metadata-2    blueprint-delivery-control-plane
data-postgres-0   /var/local-path-provisioner/pvc-cfa2bb9a-7fd6-4c4a-919f-334a52747a7e_delivery-steps_data-postgres-0   blueprint-delivery-control-plane
$ docker exec blueprint-delivery-control-plane sh -c 'ls /var/local-path-provisioner/*metadata-0/ /var/local-path-provisioner/*postgres-0/pgdata | head -8'
/var/local-path-provisioner/pvc-2660e4d0-56e9-4e45-91b9-02942dcca010_delivery-steps_wal-metadata-0/:
raft.klog

/var/local-path-provisioner/pvc-cfa2bb9a-7fd6-4c4a-919f-334a52747a7e_delivery-steps_data-postgres-0/pgdata:
PG_VERSION
base
global
pg_commit_ts
~~~

Each claim is a directory inside the node container. PostgreSQL's jobs and every Raft voter's log are files in `/var/local-path-provisioner`, and that directory exists only inside `blueprint-delivery-control-plane`. On a cloud provider the disks would be separate volumes, but the shape of the risk is the same: a region outage, a deleted account, or a mistaken `terraform destroy` takes the cluster *and* its disks together.

This lesson prepares for that and then does it on purpose: it kills the cluster's node, builds a second cluster, and brings Switchyard back there from things that were never inside the first one. Two numbers say how well it went:

- **RPO**, the recovery point objective: how much acknowledged work you're allowed to lose, measured as time. The target here is **60 seconds**.
- **RTO**, the recovery time objective: how long clients may wait for the service to come back. The target here is **15 minutes**.

## The mental model

~~~text
                     outside both clusters
   ┌────────────────────────────────────────────────────────────────┐
   │ Git (chart, ops/values-lab.yaml)   lab registry (images by     │
   │ .lab/ (keys, passwords)            digest, signatures, mirror) │
   │ backup store (S3): base backups, WAL segments, voter log copy  │
   └───────────▲──────────────────────────────────┬─────────────────┘
               │ archive, copy                    │ install, pull, restore
   ┌───────────┴───────────┐            ┌─────────▼─────────────┐
   │ cluster A (lost)      │            │ cluster B (standby)   │
   │ objects, images, PVs  │            │ rebuilt from the top  │
   └───────────────────────┘            └───────────────────────┘
~~~

| What | Where it lives in A | How it comes back in B |
|---|---|---|
| Deployments, Services, policies | The API server's database (etcd) | The chart from Git, installed with the values the pipeline deployed |
| Images | The node's image store | The lab registry, by the digests you signed, verified again before install |
| Secrets | Kubernetes Secrets | Recreated from `.lab/`, standing in for a secret store |
| Job data | PostgreSQL's claim | A base backup plus every WAL segment archived since |
| Metadata | Each voter's Raft log | One voter's log copy, given to all three voters |

Only the last two rows are **backups**. Everything else is rebuilt, because it was produced by the pipeline and can be produced again. That's why this lesson backs up no Kubernetes objects at all.

## The pattern

**Rebuild everything the pipeline can produce, back up only what it can't, and prove both numbers by losing the cluster on purpose.** A backup you have never restored is a hope; the RPO and RTO you measured in a drill are facts.

## Build it

Work in `~/blueprint/delivery` with `KUBECONFIG` and `blueprint` exported as in lesson 00, and the cluster and registry running (`docker start blueprint-delivery-control-plane blueprint-delivery-registry` after a restart).

### Step 1: Write down what is deployed

Helm keeps each release's settings inside the cluster, as a Secret in `delivery-steps`. Over this unit you've built them up one `--set` at a time, and `--reuse-values` carried them forward. When the cluster is gone, so is that Secret, and nobody remembers exactly which digests and switches were live. Save them now, into a file that lives with the chart:

~~~bash
helm get values delivery -n delivery-steps -o yaml > ops/values-lab.yaml
cat ops/values-lab.yaml
~~~

~~~text
$ helm get values delivery -n delivery-steps -o yaml > ops/values-lab.yaml
$ cat ops/values-lab.yaml
canaryImage: localhost:15119/delivery@sha256:4d6e4b3fe0c1e9a73b3b55c0a70b10acca13c96d1c468f6f8190eee9ecd2e30c
image: localhost:15119/delivery@sha256:4d6e4b3fe0c1e9a73b3b55c0a70b10acca13c96d1c468f6f8190eee9ecd2e30c
metadata:
  enabled: true
networkPolicy: true
observability:
  enabled: true
scaler:
  enabled: true
stableImage: localhost:15119/delivery@sha256:4d6e4b3fe0c1e9a73b3b55c0a70b10acca13c96d1c468f6f8190eee9ecd2e30c
~~~

Only the values you set are saved, not the chart's defaults: the three image references, all pointing at the digest you released and verified, and the four switches. (Your file may also hold settings from earlier lessons, such as `canaryFault: false`; keep them.)

From here on, every change in this lesson edits `ops/values-lab.yaml` and runs `helm upgrade delivery chart -n delivery-steps -f ops/values-lab.yaml`, so the file and the cluster can't drift apart. In a real pipeline this file is in Git and the pipeline is the only thing that runs `helm upgrade`.

It also avoids a trap you'd hit next. `--reuse-values` reuses the previous release's values **including its chart defaults**, so a default you add to `chart/values.yaml` in this lesson would be ignored, and a template that reads it would fail with `nil pointer evaluating interface {}`. (Helm's `--reset-then-reuse-values` exists for exactly that, but a values file is clearer.)

### Step 2: Credentials that work in the other cluster

The second cluster needs the same Secrets, and they don't come from a backup: they come from `.lab/`, which stands in for a secret store such as Vault or a cloud secrets manager. Two of them matter in different ways.

- **The database password** must be the one the restored database already has. PostgreSQL stores the role's password inside its data, and `POSTGRES_PASSWORD` is only read when an *empty* data directory is initialised. A restored database with a new password in its Secret would refuse the jobs API.
- **The certificates** only need to be valid and consistent. Nothing in the backups refers to them, so they can be reissued.

`ops/lab-secrets.sh` from lesson 03 refuses to run twice (`mkdir` fails), and it always makes a new password. Change it to keep the password and reissue the certificates, and to update Secrets that already exist:

<!-- file: ops/lab-secrets.sh -->
~~~bash
#!/usr/bin/env bash
set -euo pipefail
umask 077
namespace=$1
out=$2
domain=${3:-cluster.local}
# Certificates are reissued on every run. The database password is kept:
# a restored database still expects the one it was created with.
mkdir -p -m 700 "$out"
rm -rf -- "$out/gateway" "$out/peers"
bash core/ops/pki.sh "$out/gateway"
mkdir -m 700 "$out/peers"
(
  cd "$out/peers"
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -noenc -sha256 \
    -days 2 -subj '/CN=Switchyard peer lab CA' \
    -addext 'basicConstraints=critical,CA:TRUE,pathlen:0' \
    -addext 'keyUsage=critical,keyCertSign,cRLSign' -out ca.crt -keyout ca.key
  for i in 0 1 2; do
    openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -noenc \
      -subj "/CN=metadata-$i" -keyout "$i.key" -out "$i.csr"
    printf 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth,clientAuth\nsubjectAltName=DNS:metadata-%s.metadata.%s.svc.%s,URI:urn:switchyard:peer:%s\n' \
      "$i" "$namespace" "$domain" "$((i+1))" > "$i.ext"
    openssl x509 -req -in "$i.csr" -CA ca.crt -CAkey ca.key -CAcreateserial \
      -days 1 -sha256 -extfile "$i.ext" -out "$i.crt"
  done
)
[ -s "$out/db-password" ] || openssl rand -hex 18 | tr -d '\n' > "$out/db-password"
password=$(cat "$out/db-password")
printf 'postgres://switchyard:%s@postgres:5432/switchyard?sslmode=disable' "$password" > "$out/db-url"
apply() { kubectl -n "$namespace" create secret generic "$@" --dry-run=client -o yaml | kubectl -n "$namespace" apply -f -; }
apply switchyard-db --from-file=password="$out/db-password" --from-file=url="$out/db-url"
apply switchyard-gateway \
  --from-file="$out/gateway/ca.crt" --from-file="$out/gateway/gateway.crt" --from-file="$out/gateway/gateway.key"
apply switchyard-peers --from-file="$out/peers/ca.crt" \
  --from-file="$out/peers/0.crt" --from-file="$out/peers/0.key" \
  --from-file="$out/peers/1.crt" --from-file="$out/peers/1.key" \
  --from-file="$out/peers/2.crt" --from-file="$out/peers/2.key"
~~~

`kubectl create secret … --dry-run=client -o yaml | kubectl apply -f -` is the usual way to create-or-update a Secret: the first command only prints the object, and `apply` makes the cluster match it.

Check your certificates before you need them:

~~~bash
openssl x509 -enddate -noout -in .lab/step-secrets/peers/0.crt
date -u
~~~

~~~text
$ openssl x509 -enddate -noout -in .lab/step-secrets/peers/0.crt
notAfter=Dec 11 15:33:21 2026 GMT
$ date -u
Thu Dec 10 15:54:06 UTC 2026
~~~

These were made today and are still valid; yours are probably not. The certificates last a day. If yours have expired, the metadata voters have been electing nobody since, and the lesson can't back up a service that doesn't work. Reissue them and restart the voters so they read the new files:

~~~bash
bash ops/lab-secrets.sh delivery-steps "$PWD/.lab/step-secrets" 2>/dev/null
kubectl -n delivery-steps rollout restart statefulset/metadata
kubectl -n delivery-steps rollout status statefulset/metadata --timeout=180s
openssl x509 -enddate -noout -in .lab/step-secrets/peers/0.crt
~~~

~~~text
$ bash ops/lab-secrets.sh delivery-steps "$PWD/.lab/step-secrets" 2>/dev/null
secret/switchyard-db configured
secret/switchyard-gateway configured
secret/switchyard-peers configured
$ kubectl -n delivery-steps rollout restart statefulset/metadata
statefulset.apps/metadata restarted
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
$ openssl x509 -enddate -noout -in .lab/step-secrets/peers/0.crt
notAfter=Dec 11 15:54:10 2026 GMT
~~~

(`2>/dev/null` hides OpenSSL's progress lines.) All three Secrets say `configured`: `apply` updated them in place. The password inside `switchyard-db` is the same one as before, because the script found `db-password` and kept it; only the certificates are new, valid for another day. Run the same command whenever they expire. The voters were restarted one at a time, so the metadata service kept a majority throughout.

### Step 3: A backup store outside the cluster

Backups kept on the cluster they protect die with it. They go to object storage instead: in production an S3 bucket in another account or region, here **SeaweedFS**, an open-source server that speaks the S3 API, running as its own container next to the registry. Create `ops/backup-store.sh`:

<!-- file: ops/backup-store.sh -->
~~~bash
#!/usr/bin/env bash
set -euo pipefail
umask 077
name=$1
port=$2
out=$3
mkdir -p "$out"
[ -s "$out/access-key" ] || printf 'lab%s' "$(openssl rand -hex 6)" > "$out/access-key"
[ -s "$out/secret-key" ] || openssl rand -hex 24 | tr -d '\n' > "$out/secret-key"
docker run -d --name "$name" --network kind --restart unless-stopped \
  --publish "127.0.0.1:$port:8333" --volume "$name:/data" \
  --env AWS_ACCESS_KEY_ID="$(cat "$out/access-key")" \
  --env AWS_SECRET_ACCESS_KEY="$(cat "$out/secret-key")" \
  chrislusf/seaweedfs:4.57 mini -dir=/data -bucket=backups -webdav=false -admin.ui=false >/dev/null
printf 'http://%s:8333/backups' "$name" > "$out/url"
printf 'http://127.0.0.1:%s/backups' "$port" > "$out/host-url"
until curl -s -o /dev/null "http://127.0.0.1:$port/"; do sleep 1; done
printf 'backup store: %s (from the host: %s)\n' "$(cat "$out/url")" "$(cat "$out/host-url")"
~~~

- It generates an access key and a secret key once, into `.lab/backup/`, and starts SeaweedFS's single-process `mini` mode with a bucket called `backups`.
- `--network kind` puts it on the same Docker network as the cluster nodes, so Pods can reach it by container name, exactly as the nodes reach the registry. `--publish 127.0.0.1:…` lets you reach it from your shell.
- The data lives in a named Docker volume, not in the cluster, and `--restart unless-stopped` brings the store back after a reboot.
- It writes two URLs: the one Pods use (`url`) and the one your shell uses (`host-url`).

Every component talks to the store through one small script. Create `chart/files/backup/store.sh`:

<!-- file: chart/files/backup/store.sh -->
~~~sh
#!/bin/sh
# store put KEY FILE | store get KEY FILE | store list PREFIX
# Talks to an S3-compatible bucket at $BACKUP_URL with a signed request.
set -eu
s3() {
  curl -sS --fail --aws-sigv4 aws:amz:us-east-1:s3 \
    --user "$BACKUP_ACCESS_KEY:$BACKUP_SECRET_KEY" "$@"
}
case "$1" in
  put) s3 -T "$3" "$BACKUP_URL/$2" ;;
  get) s3 -o "$3" "$BACKUP_URL/$2" ;;
  list)
    # One line per object: last-modified time, size in bytes, key.
    s3 "$BACKUP_URL?list-type=2&prefix=${2:-}" | tr '<' '\n' | awk -F'>' '
      $1 == "Key" { key = $2 }
      $1 == "LastModified" { time = $2 }
      $1 == "Size" { size = $2 }
      $1 == "/Contents" { print time, size, key }' ;;
  *) echo "usage: store put|get KEY FILE, or store list PREFIX" >&2; exit 2 ;;
esac
~~~

S3 is plain HTTP. Each request is signed with the secret key (AWS Signature Version 4), and `curl` can do that itself with `--aws-sigv4`, so nothing else needs installing. `PUT` uploads an object, `GET` downloads one, and `GET` on the bucket with `list-type=2` returns an XML listing that the `awk` program turns into one line per object. `--fail` makes `curl` exit non-zero on an HTTP error, which is what lets a missing object stop a script.

Start the store, give the namespace a Secret with its address and keys, and try it from your shell:

~~~bash
bash ops/backup-store.sh blueprint-delivery-backup 18333 .lab/backup
kubectl -n delivery-steps create secret generic backup-store \
  --from-file=.lab/backup/url --from-file=.lab/backup/access-key --from-file=.lab/backup/secret-key
export BACKUP_URL=$(cat .lab/backup/host-url) BACKUP_ACCESS_KEY=$(cat .lab/backup/access-key) BACKUP_SECRET_KEY=$(cat .lab/backup/secret-key)
date > /tmp/hello && sh chart/files/backup/store.sh put hello.txt /tmp/hello
sh chart/files/backup/store.sh list
sh chart/files/backup/store.sh get missing.txt /tmp/missing; echo "exit $?"
~~~

~~~text
$ bash ops/backup-store.sh blueprint-delivery-backup 18333 .lab/backup
backup store: http://blueprint-delivery-backup:8333/backups (from the host: http://127.0.0.1:18333/backups)
$ kubectl -n delivery-steps create secret generic backup-store --from-file=.lab/backup/url --from-file=.lab/backup/access-key --from-file=.lab/backup/secret-key
secret/backup-store created
$ export BACKUP_URL=$(cat .lab/backup/host-url) BACKUP_ACCESS_KEY=$(cat .lab/backup/access-key) BACKUP_SECRET_KEY=$(cat .lab/backup/secret-key)
$ date > /tmp/hello && sh chart/files/backup/store.sh put hello.txt /tmp/hello
$ sh chart/files/backup/store.sh list
2026-12-10T15:55:01.000Z 29 hello.txt
$ sh chart/files/backup/store.sh get missing.txt /tmp/missing; echo "exit $?"
curl: (22) The requested URL returned error: 404
exit 22
~~~

The upload landed, the listing shows its time, size and key, and asking for an object that isn't there fails with HTTP 404 and exit code 22: a script that depends on a backup will stop instead of carrying on with nothing.

Keep these three variables exported; later steps list the store from your shell.

### Step 4: Logical dumps, and the RPO they give

The simplest backup is a **logical dump**: `pg_dump` connects like a client and writes out the schema and every row, as of one moment. Add the shared pieces to `chart/values.yaml`. Under `database:`:

<!-- edit: chart/values.yaml -->
~~~yaml
  secret: switchyard-db
metadata:
~~~

to:

~~~yaml
  secret: switchyard-db
  dumps: false
  dumpSchedule: "*/5 * * * *"
  archive: false
  archiveTimeout: 30s
  restore: false
metadata:
~~~

Under `metadata:`:

<!-- edit: chart/values.yaml -->
~~~yaml
  gatewaySecret: switchyard-gateway
~~~

to:

~~~yaml
  gatewaySecret: switchyard-gateway
  logCopies: false
  restore: false
  restoreFrom: metadata-0
~~~

And at the end of the file:

<!-- edit: chart/values.yaml -->
~~~yaml
networkPolicy: false
~~~

to:

~~~yaml
networkPolicy: false
backup:
  secret: backup-store
  image: curlimages/curl:8.18.0
~~~

Every container that talks to the store gets the same three variables from the Secret. Add a helper to the end of `chart/templates/_helpers.tpl`:

<!-- edit: chart/templates/_helpers.tpl -->
~~~yaml
seccompProfile: {type: RuntimeDefault}
{{- end -}}
~~~

to:

~~~yaml
seccompProfile: {type: RuntimeDefault}
{{- end -}}
{{- define "delivery.storeEnv" -}}
- name: BACKUP_URL
  valueFrom: {secretKeyRef: {name: {{ .Values.backup.secret }}, key: url}}
- name: BACKUP_ACCESS_KEY
  valueFrom: {secretKeyRef: {name: {{ .Values.backup.secret }}, key: access-key}}
- name: BACKUP_SECRET_KEY
  valueFrom: {secretKeyRef: {name: {{ .Values.backup.secret }}, key: secret-key}}
{{- end -}}
~~~

Then create `chart/templates/backup.yaml`, a ConfigMap carrying `store.sh` and a CronJob that dumps on a schedule:

<!-- file: chart/templates/backup.yaml -->
~~~yaml
{{- if or .Values.database.dumps .Values.database.archive .Values.database.restore .Values.metadata.logCopies .Values.metadata.restore }}
apiVersion: v1
kind: ConfigMap
metadata: {name: backup-tools}
data:
  store.sh: |
{{ .Files.Get "files/backup/store.sh" | indent 4 }}
{{- end }}
{{- if and .Values.database.enabled .Values.database.dumps }}
---
apiVersion: batch/v1
kind: CronJob
metadata: {name: dump}
spec:
  schedule: {{ .Values.database.dumpSchedule | quote }}
  concurrencyPolicy: Forbid
  successfulJobsHistoryLimit: 2
  failedJobsHistoryLimit: 2
  jobTemplate:
    spec:
      backoffLimit: 1
      activeDeadlineSeconds: 120
      template:
        metadata: {labels: {app: dump}}
        spec:
          restartPolicy: Never
          automountServiceAccountToken: false
          securityContext:
            runAsNonRoot: true
            runAsUser: 999
            runAsGroup: 999
            seccompProfile: {type: RuntimeDefault}
          containers:
          - name: dump
            image: {{ .Values.database.image | quote }}
            securityContext: {{- include "delivery.security" . | nindent 14 }}
            command: [/bin/sh, -ec]
            args:
            - |
              at=$(date -u +%Y%m%dT%H%M%SZ)
              pg_dump -h postgres -U switchyard -d switchyard -Fc -f /tmp/switchyard.dump
              sh /backup/store.sh put "dumps/$at.dump" /tmp/switchyard.dump
              echo "dump $at: $(stat -c %s /tmp/switchyard.dump) bytes"
            env:
            {{- include "delivery.storeEnv" . | nindent 12 }}
            - name: PGPASSWORD
              valueFrom: {secretKeyRef: {name: {{ .Values.database.secret }}, key: password}}
            volumeMounts:
            - {name: tmp, mountPath: /tmp}
            - {name: tools, mountPath: /backup, readOnly: true}
          volumes:
          - {name: tmp, emptyDir: {}}
          - {name: tools, configMap: {name: backup-tools}}
{{- end }}
~~~

- The ConfigMap exists whenever any backup or restore feature is on, so every Pod that needs `store.sh` can mount it at `/backup`.
- The CronJob runs `pg_dump -Fc` (PostgreSQL's compressed custom format) every five minutes, names the file after the time it started, and uploads it. `concurrencyPolicy: Forbid` stops a slow dump from overlapping the next one.
- The dump Pod is labelled `app: dump`. Lesson 10's policy only lets `jobs` and `migrate` reach PostgreSQL, so add it in `chart/templates/policy.yaml`:

<!-- edit: chart/templates/policy.yaml -->
~~~yaml
        matchExpressions: [{key: app, operator: In, values: [jobs, migrate]}]
~~~

to:

~~~yaml
        matchExpressions: [{key: app, operator: In, values: [jobs, migrate, dump]}]
~~~

The dump Pod runs `database.image`, and so does the upload, which needs `curl`. The official PostgreSQL image doesn't have it (try it, and the Job's log says `curl: not found`). Build a slightly bigger image, `ops/postgres.Dockerfile`:

<!-- file: ops/postgres.Dockerfile -->
~~~dockerfile
FROM postgres:17
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl \
 && rm -rf /var/lib/apt/lists/*
~~~

It goes through the same pipeline as your own image: build, publish, sign with the SBOM attached, verify. The standby cluster will verify it again before running it.

~~~bash
export COSIGN_PASSWORD="$(cat .lab/signing/password)"
docker build -q --provenance=false -t switchyard-postgres:17 -f ops/postgres.Dockerfile ops
bash ops/publish.sh switchyard-postgres:17 localhost:15119/postgres:17 2>/dev/null > .lab/postgres.ref
bash ops/sign.sh "$(cat .lab/postgres.ref)" .lab/signing/lab.key 2>/dev/null
bash ops/verify-release.sh "$(cat .lab/postgres.ref)" .lab/signing/lab.pub 2>/dev/null
~~~

~~~text
$ docker build -q --provenance=false -t switchyard-postgres:17 -f ops/postgres.Dockerfile ops
sha256:a890a6146284f9ec94e6d5bfeb0144d2d15c2d48afb13ecd8f9b13dbb2e70c54
$ bash ops/publish.sh switchyard-postgres:17 localhost:15119/postgres:17 2>/dev/null > .lab/postgres.ref
$ bash ops/sign.sh "$(cat .lab/postgres.ref)" .lab/signing/lab.key 2>/dev/null
$ bash ops/verify-release.sh "$(cat .lab/postgres.ref)" .lab/signing/lab.pub 2>/dev/null
signature and SPDX attestation verified for localhost:15119/postgres@sha256:a890a6146284f9ec94e6d5bfeb0144d2d15c2d48afb13ecd8f9b13dbb2e70c54
~~~

Turn dumps on and switch the image in `ops/values-lab.yaml`, adding a `database:` key at the end (your digest is the one in `.lab/postgres.ref`):

~~~yaml
database:
  dumps: true
  image: localhost:15119/postgres@sha256:a890a6146284f9ec94e6d5bfeb0144d2d15c2d48afb13ecd8f9b13dbb2e70c54
~~~

<!-- run: helm lint chart --set database.dumps=true && helm template delivery chart --set database.dumps=true,networkPolicy=true >/dev/null -->

Lesson 03's `migrate` Job also uses `database.image`, and a Job's Pod template can't change once the Job exists: the upgrade would fail with `field is immutable`. Delete the finished Job first. The upgrade creates it again, and the migration script skips everything already applied. Then run one dump now instead of waiting for the schedule:

~~~bash
kubectl -n delivery-steps delete job migrate
helm upgrade delivery chart -n delivery-steps -f ops/values-lab.yaml
kubectl -n delivery-steps rollout status statefulset/postgres --timeout=180s
kubectl -n delivery-steps wait --for=condition=complete job/migrate --timeout=150s
kubectl -n delivery-steps create job --from=cronjob/dump dump-now
kubectl -n delivery-steps wait --for=condition=complete job/dump-now --timeout=90s
kubectl -n delivery-steps logs job/dump-now
sh chart/files/backup/store.sh list dumps/
~~~

~~~text
$ kubectl -n delivery-steps delete job migrate
job.batch "migrate" deleted from delivery-steps namespace
$ helm upgrade delivery chart -n delivery-steps -f ops/values-lab.yaml | grep -E "STATUS|REVISION"
STATUS: deployed
REVISION: 4
$ kubectl -n delivery-steps rollout status statefulset/postgres --timeout=180s
Waiting for partitioned roll out to finish: 0 out of 1 new pods have been updated...
Waiting for 1 pods to be ready...
Waiting for 1 pods to be ready...
Waiting for 1 pods to be ready...
partitioned roll out complete: 1 new pods have been updated...
$ kubectl -n delivery-steps wait --for=condition=complete job/migrate --timeout=150s
job.batch/migrate condition met
$ kubectl -n delivery-steps create job --from=cronjob/dump dump-now
job.batch/dump-now created
$ kubectl -n delivery-steps wait --for=condition=complete job/dump-now --timeout=90s
job.batch/dump-now condition met
$ kubectl -n delivery-steps logs job/dump-now
dump 20261210T155817Z: 9454 bytes
$ sh chart/files/backup/store.sh list dumps/
2026-12-10T15:58:17.000Z 9454 dumps/20261210T155817Z.dump
~~~

- The `migrate` Job ran again against the existing database and completed: nothing to apply.
- `dump … 9454 bytes`: the whole lab database, compressed, is 9 KB. A production database takes minutes or hours to dump, which matters below.
- The object's name is the moment the dump **started**; that's the moment it describes.

Look inside the dump without restoring it. `pg_restore -l` prints its table of contents:

~~~bash
key=$(sh chart/files/backup/store.sh list dumps/ | tail -1 | awk '{print $3}')
sh chart/files/backup/store.sh get "$key" /tmp/switchyard.dump
docker run --rm -v /tmp/switchyard.dump:/switchyard.dump:ro postgres:17 pg_restore -l /switchyard.dump | grep -E "^;.*(Archive created|Dumped from)|TABLE DATA"
~~~

~~~text
$ sh chart/files/backup/store.sh get dumps/20261210T155817Z.dump /tmp/switchyard.dump
$ docker run --rm -v /tmp/switchyard.dump:/switchyard.dump:ro postgres:17 pg_restore -l /switchyard.dump | grep -E "^;.*(Archive created|Dumped from)|TABLE DATA"
; Archive created at 2026-12-10 15:58:17 UTC
;     Dumped from database version: 17.11 (Debian 17.11-1.pgdg13+2)
3454; 0 16403 TABLE DATA public job_effects switchyard
3453; 0 16391 TABLE DATA public jobs switchyard
3451; 0 16385 TABLE DATA public schema_migrations switchyard
3455; 0 16413 TABLE DATA public submission_keys switchyard
~~~

A dump is a complete, portable copy of the database **as of the moment it started**. Anything committed after that is in no dump until the next one. So the RPO of five-minute dumps is up to five minutes plus however long the next dump takes to run and upload: five times the 60-second target. Dumping every minute would only move the problem, since each dump reads the whole database, and a large one takes longer than a minute to write.

Keep the dumps anyway. They answer a different question: "give me the table as it was before someone deleted half of it", which continuous archiving answers too, but only by replaying to a point in time.

### Step 5: Continuous archiving

PostgreSQL already writes every change twice: once to the data files, eventually, and first to the **write-ahead log** (WAL), a sequence of 16 MiB **segment** files in `pg_wal/`. Core 03 relied on the WAL for crash recovery. It's also the basis of a much better backup:

- a **base backup**: a copy of the data files, taken while the database runs, and
- **every WAL segment** written since, shipped to the store as each one fills up.

Restoring means unpacking the base backup and replaying the archived WAL on top, up to the last segment that reached the store. So the RPO is no longer "since the last dump" but "since the last archived segment". A quiet database might take hours to fill 16 MiB, so `archive_timeout` forces a switch to a new segment after a set time whenever anything was written: with 30 seconds, at most about 30 seconds of commits are on the node and nowhere else.

PostgreSQL runs `archive_command` for each finished segment and only recycles the segment once the command exits 0. The image from step 4 has the `curl` that command needs.

Now the StatefulSet. Replace `chart/templates/database.yaml`:

<!-- file: chart/templates/database.yaml -->
~~~yaml
{{- if .Values.database.enabled }}
apiVersion: v1
kind: ConfigMap
metadata: {name: migrations}
data:
{{ (.Files.Glob "files/db/**").AsConfig | indent 2 }}
---
apiVersion: v1
kind: Service
metadata: {name: postgres}
spec:
  selector: {app: postgres}
  ports: [{name: pg, port: 5432, targetPort: pg}]
---
apiVersion: apps/v1
kind: StatefulSet
metadata: {name: postgres}
spec:
  serviceName: postgres
  replicas: 1
  selector: {matchLabels: {app: postgres}}
  template:
    metadata: {labels: {app: postgres}}
    spec:
      automountServiceAccountToken: false
      securityContext:
        runAsNonRoot: true
        runAsUser: 999
        runAsGroup: 999
        fsGroup: 999
        seccompProfile: {type: RuntimeDefault}
      {{- if .Values.database.restore }}
      initContainers:
      - name: restore
        image: {{ .Values.database.image | quote }}
        securityContext: {{- include "delivery.security" . | nindent 10 }}
        command: [/bin/sh, -ec]
        args:
        - |
          if [ -s "$PGDATA/PG_VERSION" ]; then echo "data directory exists: nothing to restore"; exit 0; fi
          base=$(sh /backup/store.sh list base/ | sort -k3 | tail -1 | cut -d' ' -f3)
          test -n "$base" || { echo "no base backup in the store" >&2; exit 1; }
          mkdir -p "$PGDATA" && chmod 700 "$PGDATA"
          sh /backup/store.sh get "$base" /tmp/base.tar.gz
          tar -xzf /tmp/base.tar.gz -C "$PGDATA"
          touch "$PGDATA/recovery.signal"
          echo "restored $base; WAL replay starts when PostgreSQL does"
        env:
        {{- include "delivery.storeEnv" . | nindent 8 }}
        - {name: PGDATA, value: /var/lib/postgresql/data/pgdata}
        volumeMounts:
        - {name: data, mountPath: /var/lib/postgresql/data}
        - {name: tools, mountPath: /backup, readOnly: true}
      {{- end }}
      containers:
      - name: postgres
        image: {{ .Values.database.image | quote }}
        securityContext: {{- include "delivery.security" . | nindent 10 }}
        {{- if or .Values.database.archive .Values.database.restore }}
        args:
        - postgres
        {{- if .Values.database.archive }}
        - -c
        - archive_mode=on
        - -c
        - archive_timeout={{ .Values.database.archiveTimeout }}
        - -c
        - archive_command=gzip -c %p > /tmp/%f.gz && sh /backup/store.sh put wal/%f.gz /tmp/%f.gz && rm /tmp/%f.gz
        {{- end }}
        - -c
        - restore_command=sh /backup/store.sh get wal/%f.gz %p.gz && gzip -df %p.gz
        {{- end }}
        env:
        {{- if or .Values.database.archive .Values.database.restore }}
        {{- include "delivery.storeEnv" . | nindent 8 }}
        {{- end }}
        - {name: POSTGRES_USER, value: switchyard}
        - {name: POSTGRES_DB, value: switchyard}
        - {name: PGDATA, value: /var/lib/postgresql/data/pgdata}
        - name: POSTGRES_PASSWORD
          valueFrom:
            secretKeyRef: {name: {{ .Values.database.secret }}, key: password}
        ports: [{name: pg, containerPort: 5432}]
        readinessProbe:
          exec: {command: [pg_isready, -h, 127.0.0.1, -U, switchyard]}
          periodSeconds: 2
        volumeMounts:
        - {name: data, mountPath: /var/lib/postgresql/data}
        {{- if or .Values.database.archive .Values.database.restore }}
        - {name: tools, mountPath: /backup, readOnly: true}
        {{- end }}
        resources:
          requests: {cpu: 100m, memory: 64Mi}
          limits: {memory: 512Mi}
      {{- if or .Values.database.archive .Values.database.restore }}
      volumes:
      - {name: tools, configMap: {name: backup-tools}}
      {{- end }}
  volumeClaimTemplates:
  - metadata: {name: data}
    spec:
      accessModes: [ReadWriteOnce]
      resources:
        requests: {storage: 512Mi}
---
apiVersion: batch/v1
kind: Job
metadata: {name: migrate}
spec:
  activeDeadlineSeconds: 150
  template:
    metadata: {labels: {app: migrate}}
    spec:
      restartPolicy: OnFailure
      automountServiceAccountToken: false
      securityContext:
        runAsNonRoot: true
        runAsUser: 999
        runAsGroup: 999
        seccompProfile: {type: RuntimeDefault}
      containers:
      - name: migrate
        image: {{ .Values.database.image | quote }}
        securityContext: {{- include "delivery.security" . | nindent 10 }}
        command: [/bin/sh, -ec]
        args:
        - |
          until pg_isready -q -h postgres -U switchyard; do sleep 2; done
          exec psql -h postgres -U switchyard -d switchyard -X -v ON_ERROR_STOP=1 -f /db/migrate.sql
        env:
        - name: PGPASSWORD
          valueFrom:
            secretKeyRef: {name: {{ .Values.database.secret }}, key: password}
        volumeMounts: [{name: sql, mountPath: /db, readOnly: true}]
      volumes:
      - name: sql
        configMap:
          name: migrations
          items:
          - {key: migrate.sql, path: migrate.sql}
          {{- range $path, $_ := .Files.Glob "files/db/migrations/*.sql" }}
          - {key: {{ base $path }}, path: {{ printf "migrations/%s" (base $path) }}}
          {{- end }}
{{- end }}
~~~

Three additions, all behind switches:

- With `database.archive`, PostgreSQL starts with `archive_mode=on`, the timeout, and an `archive_command` that compresses the segment into `/tmp` and uploads it as `wal/<segment>.gz`. `%p` is the segment's path and `%f` its file name. The `&&` chain means any failing step makes the whole command fail, so PostgreSQL keeps the segment and tries again.
- `restore_command` is the reverse, used only while recovering: fetch `wal/<segment>.gz` and unpack it where PostgreSQL asked. When the store has no such segment, `curl` fails and PostgreSQL takes that as the end of the archive.
- With `database.restore`, an init container runs before PostgreSQL. If the data directory is empty, it downloads the newest base backup, unpacks it, and creates `recovery.signal`, the file that tells PostgreSQL to replay archived WAL before accepting writes. If the directory already holds a database, it does nothing, so a restarted Pod never restores over live data.

Base backups come from `pg_basebackup`, which asks the running server for a consistent copy. Create `ops/base-backup.sh`:

<!-- file: ops/base-backup.sh -->
~~~bash
#!/usr/bin/env bash
set -euo pipefail
namespace=$1
# pg_basebackup copies the running cluster's files. -X none leaves the WAL out:
# the archive already holds it, and pg_basebackup waits until it does.
kubectl -n "$namespace" exec postgres-0 -c postgres -- sh -ec '
  at=$(date -u +%Y%m%dT%H%M%SZ)
  rm -rf /tmp/base && mkdir /tmp/base
  pg_basebackup -U switchyard -D /tmp/base -Ft -z -X none
  sh /backup/store.sh put "base/$at.tar.gz" /tmp/base/base.tar.gz
  echo "base backup $at: $(stat -c %s /tmp/base/base.tar.gz) bytes"
  rm -rf /tmp/base'
~~~

It runs inside the PostgreSQL container, where the local socket is trusted, writes a compressed tar file (`-Ft -z`), and uploads it as `base/<time>.tar.gz`. `-X none` leaves WAL out of the tar file because the archive has it, and `pg_basebackup` waits until the last segment it needs is archived before it reports success.

Turn archiving on in `ops/values-lab.yaml`, under `database:`:

~~~yaml
  archive: true
~~~

<!-- run: helm lint chart --set database.archive=true,database.restore=true && helm template delivery chart --set database.archive=true,database.restore=true >/dev/null -->

PostgreSQL restarts with the new settings. Then take the first base backup:

~~~bash
helm upgrade delivery chart -n delivery-steps -f ops/values-lab.yaml
kubectl -n delivery-steps rollout status statefulset/postgres --timeout=180s
bash ops/base-backup.sh delivery-steps
~~~

~~~text
$ helm upgrade delivery chart -n delivery-steps -f ops/values-lab.yaml | grep -E "STATUS|REVISION"
STATUS: deployed
REVISION: 5
$ kubectl -n delivery-steps rollout status statefulset/postgres --timeout=180s
Waiting for partitioned roll out to finish: 0 out of 1 new pods have been updated...
Waiting for 1 pods to be ready...
Waiting for 1 pods to be ready...
Waiting for 1 pods to be ready...
partitioned roll out complete: 1 new pods have been updated...
$ bash ops/base-backup.sh delivery-steps
NOTICE:  all required WAL segments have been archived
base backup 20261210T155840Z: 4113510 bytes
~~~

`all required WAL segments have been archived` is `pg_basebackup` waiting for the archive to hold every segment the copy needs before it reports success. The 4 MB file is the whole data directory, compressed.

Watch the archive grow. Submit a job, wait a minute, then look at PostgreSQL's own record of its archiver and at the store:

~~~bash
kubectl -n delivery-steps port-forward svc/frontend-entry 18080:8080 >/dev/null 2>&1 &
sleep 2; curl -s localhost:18080/jobs -H 'Content-Type: application/json' -d '{"description":"archived","duration_ms":0}'; echo
sleep 65
kubectl -n delivery-steps exec postgres-0 -c postgres -- psql -U switchyard -xc "select archived_count, last_archived_wal, last_archived_time, failed_count, last_failed_time from pg_stat_archiver"
sh chart/files/backup/store.sh list wal/
~~~

~~~text
$ kubectl -n delivery-steps port-forward svc/frontend-entry 18080:8080 >/dev/null 2>&1 &
$ sleep 2; curl -s localhost:18080/jobs -H 'Content-Type: application/json' -d '{"description":"archived","duration_ms":0}'; echo
{"id":4,"state":"queued","description":"archived","duration_ms":0,"created_at":"2026-12-10T15:58:51.188946Z","updated_at":"2026-12-10T15:58:51.188946Z"}

$ sleep 65
$ kubectl -n delivery-steps exec postgres-0 -c postgres -- psql -U switchyard -xc "select archived_count, last_archived_wal, last_archived_time, failed_count, last_failed_time from pg_stat_archiver"
-[ RECORD 1 ]------+------------------------------
archived_count     | 4
last_archived_wal  | 000000010000000000000003
last_archived_time | 2026-12-10 15:59:12.910993+00
failed_count       | 0
last_failed_time   |

$ sh chart/files/backup/store.sh list wal/
2026-12-10T15:58:41.000Z 2511522 wal/000000010000000000000001.gz
2026-12-10T15:58:42.000Z 241 wal/000000010000000000000002.00000028.backup.gz
2026-12-10T15:58:42.000Z 16507 wal/000000010000000000000002.gz
2026-12-10T15:59:12.000Z 17542 wal/000000010000000000000003.gz
~~~

- `pg_stat_archiver` counts segments archived and **failed**. `failed_count` above zero with `last_failed_time` newer than `last_archived_time` means archiving is broken right now, and the RPO is growing with every commit. That's the number to alert on.
- Segment `…01` was archived when archiving was switched on; it holds the database's whole history since it was created, so it compresses to 2.5 MB. Segment `…02` was closed by the base backup, and its `.backup` file records where the backup started and ended in the WAL: a restore needs every segment from there on.
- Segment `…03` holds the job you submitted. It was closed at `15:59:12`, 30 seconds after the previous switch, by `archive_timeout`. After that nothing was written, so no further segments were closed: an idle database doesn't fill the store with empty segments.

Behind the scenes, look at the same segments on the database's own disk:

~~~bash
kubectl -n delivery-steps exec postgres-0 -c postgres -- ls -l /var/lib/postgresql/data/pgdata/pg_wal
kubectl -n delivery-steps exec postgres-0 -c postgres -- ls /var/lib/postgresql/data/pgdata/pg_wal/archive_status
~~~

~~~text
$ kubectl -n delivery-steps exec postgres-0 -c postgres -- ls -l /var/lib/postgresql/data/pgdata/pg_wal
total 49164
-rw------- 1 postgres postgres 16777216 Dec 10 15:58 000000010000000000000001
-rw------- 1 postgres postgres 16777216 Dec 10 15:58 000000010000000000000002
-rw------- 1 postgres postgres      338 Dec 10 15:58 000000010000000000000002.00000028.backup
-rw------- 1 postgres postgres 16777216 Dec 10 15:59 000000010000000000000003
drwx------ 2 postgres postgres     4096 Dec 10 15:59 archive_status
drwx------ 2 postgres postgres     4096 Dec 10 15:53 summaries
$ kubectl -n delivery-steps exec postgres-0 -c postgres -- ls /var/lib/postgresql/data/pgdata/pg_wal/archive_status
000000010000000000000001.done
000000010000000000000002.00000028.backup.done
000000010000000000000002.done
000000010000000000000003.done
~~~

- Every segment is exactly 16 MiB on disk, however little it holds. Segment `…03` is 17,542 bytes in the store: a segment closed early by `archive_timeout` is mostly zeros, and zeros compress to nearly nothing. Without the `gzip`, a lab that writes a little every 30 seconds would upload almost 2 GB an hour.
- `archive_status/` is how PostgreSQL tracks the archive. A `.ready` file means "waiting for `archive_command` to succeed"; it becomes `.done` when the command exits 0, and only then may the segment be recycled. A pile of `.ready` files is a broken archive, seen from the inside.

Stop the port-forward with `kill %1`.

### Step 6: Copies of the voters' logs

The metadata voters keep their state in `/data/raft.klog`, the Rust log from Core 04, on each voter's claim. Back it up with a **sidecar**: a second container in each voter's Pod that mounts the same claim read-only and copies the log to the store whenever it changes. In `chart/templates/metadata.yaml`, add a restore init container after `private-directory`:

<!-- edit: chart/templates/metadata.yaml -->
~~~yaml
        volumeMounts: [{name: sockets, mountPath: /run/meta}]
      containers:
~~~

to:

~~~yaml
        volumeMounts: [{name: sockets, mountPath: /run/meta}]
      {{- if .Values.metadata.restore }}
      - name: restore
        image: {{ .Values.backup.image | quote }}
        securityContext: {{- include "delivery.security" . | nindent 10 }}
        command: [/bin/sh, -ec]
        args:
        - |
          if [ -s /data/raft.klog ]; then echo "log exists: nothing to restore"; exit 0; fi
          sh /backup/store.sh get metadata/{{ .Values.metadata.restoreFrom }}.klog /data/raft.klog
          echo "restored $(stat -c %s /data/raft.klog) bytes from {{ .Values.metadata.restoreFrom }}"
        env: {{- include "delivery.storeEnv" . | nindent 8 }}
        volumeMounts:
        - {name: wal, mountPath: /data}
        - {name: tools, mountPath: /backup, readOnly: true}
      {{- end }}
      containers:
~~~

then the sidecar, after the `gateway` container:

<!-- edit: chart/templates/metadata.yaml -->
~~~yaml
      volumes:
      - {name: sockets, emptyDir: {}}
~~~

to:

~~~yaml
      {{- if .Values.metadata.logCopies }}
      - name: log-copy
        image: {{ .Values.backup.image | quote }}
        securityContext: {{- include "delivery.security" . | nindent 10 }}
        command: [/bin/sh, -c]
        args:
        - |
          trap 'exit 0' TERM
          last= age=0
          while true; do
            now=$(stat -c %s-%Y /data/raft.klog 2>/dev/null)
            if [ -n "$now" ] && { [ "$now" != "$last" ] || [ "$age" -ge 20 ]; }; then
              cp /data/raft.klog /tmp/copy &&
                sh /backup/store.sh put "metadata/$HOSTNAME.klog" /tmp/copy &&
                echo "copied $(stat -c %s /tmp/copy) bytes" && last=$now age=0
            fi
            sleep 15 & wait $!
            age=$((age + 1))
          done
        env: {{- include "delivery.storeEnv" . | nindent 8 }}
        volumeMounts:
        - {name: wal, mountPath: /data, readOnly: true}
        - {name: tools, mountPath: /backup, readOnly: true}
        resources:
          requests: {cpu: 5m, memory: 8Mi}
          limits: {memory: 32Mi}
      {{- end }}
      volumes:
      - {name: sockets, emptyDir: {}}
~~~

and the ConfigMap volume after the `gateway` Secret's volume:

<!-- edit: chart/templates/metadata.yaml -->
~~~yaml
        secret: {secretName: {{ .Values.metadata.gatewaySecret }}, defaultMode: 288}
  volumeClaimTemplates:
~~~

to:

~~~yaml
        secret: {secretName: {{ .Values.metadata.gatewaySecret }}, defaultMode: 288}
      {{- if or .Values.metadata.logCopies .Values.metadata.restore }}
      - {name: tools, configMap: {name: backup-tools}}
      {{- end }}
  volumeClaimTemplates:
~~~

- The sidecar compares the file's size and modification time every 15 seconds and uploads a copy when they changed, as `metadata/metadata-0.klog` and so on, so the metadata RPO is about 15 seconds. It also uploads every 5 minutes (20 rounds) even without a change, so a copy that went missing from the store comes back on its own.
- It copies a file that `metad-wal` may be appending to at that very moment, so the copy can end in half a record. That's exactly what a power cut leaves behind, and Core 04's log was built for it: on open, it checks each record and truncates a torn tail. A copy of a live append-only log is a **crash image**, and it's safe because the log's own recovery is.
- The script is the container's first process, and a shell running as PID 1 ignores `SIGTERM` unless it sets a handler. Without the `trap`, every voter would wait out its 30-second grace period before being replaced. `sleep 15 & wait $!` lets the signal interrupt the sleep instead of waiting for it.
- The restore init container gives **every** voter the **same** copy, `metadata-0`'s, by default. The "Break it" at the end shows why not just one.

Turn the copies on in `ops/values-lab.yaml`:

~~~yaml
metadata:
  logCopies: true
~~~

<!-- run: helm lint chart --set metadata.enabled=true,metadata.logCopies=true,metadata.restore=true && helm template delivery chart --set metadata.enabled=true,metadata.logCopies=true,metadata.restore=true >/dev/null -->

~~~bash
helm upgrade delivery chart -n delivery-steps -f ops/values-lab.yaml
kubectl -n delivery-steps rollout status statefulset/metadata --timeout=240s
kubectl -n delivery-steps logs metadata-0 -c log-copy
sh chart/files/backup/store.sh list metadata/
~~~

~~~text
$ helm upgrade delivery chart -n delivery-steps -f ops/values-lab.yaml | grep -E "STATUS|REVISION"
STATUS: deployed
REVISION: 6
$ kubectl -n delivery-steps rollout status statefulset/metadata --timeout=240s | tail -1
partitioned roll out complete: 3 new pods have been updated...
$ kubectl -n delivery-steps get pods -l app=metadata
NAME         READY   STATUS    RESTARTS   AGE
metadata-0   4/4     Running   0          4s
metadata-1   4/4     Running   0          8s
metadata-2   4/4     Running   0          34s
$ kubectl -n delivery-steps logs metadata-0 -c log-copy
copied 2191 bytes
$ sh chart/files/backup/store.sh list metadata/
2026-12-10T16:00:45.000Z 2191 metadata/metadata-0.klog
2026-12-10T16:00:41.000Z 1584 metadata/metadata-1.klog
2026-12-10T16:00:37.000Z 2395 metadata/metadata-2.klog
~~~

Each voter is now `4/4`: `metad`, `peer-bridge`, `gateway` and `log-copy`. The StatefulSet replaced them one at a time, from `metadata-2` down. Each sidecar uploaded its voter's log as soon as it started.

The three copies have different sizes although the voters agree on every committed entry. Each voter's log also records its own term and vote, and each voter voted differently over the elections in this unit. Any one copy holds the whole committed history up to when it was taken.

### Step 7: Make the standby independent of the internet

A new cluster starts with an empty image store. Your images come from the lab registry, which lives outside the cluster, but PostgreSQL's sidecars and the observability stack come from Docker Hub. Two things make that a recovery problem:

- the kubelet pulls **one image at a time** by default, so a slow pull holds up every Pod behind it, and
- during a real outage the public registry is one more dependency that can be slow, rate-limited or down.

In the first run of this drill for the lesson, the standby's `curl` image took 1.8 seconds to download after waiting almost 22 minutes in the queue behind Grafana. That alone breaks a 15-minute RTO.

So the standby pulls everything from the lab registry. Copy the third-party images there under the same paths Docker Hub uses, `ops/mirror-images.sh`:

<!-- file: ops/mirror-images.sh -->
~~~bash
#!/usr/bin/env bash
set -euo pipefail
# Copy third-party images from this machine into the lab registry, under the
# paths Docker Hub uses, so a node told to try the lab registry first for
# docker.io finds them there.
registry=$1
shift
for image in "$@"; do
  repo=${image%:*}
  [[ "$repo" == */* ]] || repo="library/$repo"
  docker tag "$image" "$registry/$repo:${image##*:}"
  docker push --platform linux/amd64 -q "$registry/$repo:${image##*:}"
done
~~~

`--platform linux/amd64` pushes only the platform your machine pulled; the registry would otherwise ask for every platform in the image's index, and you don't have them.

The standby cluster's node is then told to try the lab registry first for `docker.io`, and to fall back to Docker Hub only if the mirror doesn't have an image. That's a `hosts.toml` file for containerd, the same mechanism lesson 06's `registry.sh` used for `localhost:15119`. Create `ops/standby.sh`:

<!-- file: ops/standby.sh -->
~~~bash
#!/usr/bin/env bash
set -euo pipefail
# Create a second kind cluster that pulls only from the lab registry: release
# images by digest, and Docker Hub images from the mirror, falling back to Hub.
cluster=$1
port=$2
registry=$3
kubeconfig=$4
kind create cluster --name "$cluster" --kubeconfig "$kubeconfig"
while IFS= read -r node; do
  docker exec "$node" mkdir -p "/etc/containerd/certs.d/localhost:$port" /etc/containerd/certs.d/docker.io
  printf '[host."http://%s:5000"]\n  capabilities = ["pull", "resolve"]\n' "$registry" |
    docker exec -i "$node" tee "/etc/containerd/certs.d/localhost:$port/hosts.toml" >/dev/null
  printf 'server = "https://registry-1.docker.io"\n\n[host."http://%s:5000"]\n  capabilities = ["pull", "resolve"]\n' "$registry" |
    docker exec -i "$node" tee /etc/containerd/certs.d/docker.io/hosts.toml >/dev/null
done < <(kind get nodes --name "$cluster")
printf 'standby cluster %s pulls from %s\n' "$cluster" "$registry"
~~~

Mirror now, while the cluster you're protecting is healthy. On a real platform the same rule holds: whatever a recovery needs must already be somewhere that doesn't depend on the thing that failed.

~~~bash
bash ops/mirror-images.sh localhost:15119 curlimages/curl:8.18.0 otel/opentelemetry-collector:0.162.0 \
  prom/prometheus:v3.15.0 grafana/grafana:13.2.3 2>/dev/null
curl -s localhost:15119/v2/_catalog; echo
~~~

~~~text
$ bash ops/mirror-images.sh localhost:15119 curlimages/curl:8.18.0 otel/opentelemetry-collector:0.162.0 prom/prometheus:v3.15.0 grafana/grafana:13.2.3 2>/dev/null | grep "^localhost"
localhost:15119/curlimages/curl:8.18.0
localhost:15119/otel/opentelemetry-collector:0.162.0
localhost:15119/prom/prometheus:v3.15.0
localhost:15119/grafana/grafana:13.2.3
$ curl -s localhost:15119/v2/_catalog; echo
{"repositories":["curlimages/curl","delivery","grafana/grafana","otel/opentelemetry-collector","postgres","prom/prometheus"]}
~~~

The registry now holds your two images and the four third-party ones, under their Docker Hub names. Nothing else changed in cluster A: it still pulls from Docker Hub as before.

### Step 8: Lose the cluster

Two more scripts. `ops/write-loop.sh` plays a client that submits a job every second and records the id and time of each one the API acknowledged:

<!-- file: ops/write-loop.sh -->
~~~bash
#!/usr/bin/env bash
# Submit one job a second through the entry and print "id created_at" for each
# acknowledged one. Run it in the background; stop it with kill.
entry=$1
while true; do
  curl -s --max-time 2 "$entry/jobs" -H 'Content-Type: application/json' \
    -d '{"description":"drill","duration_ms":0}' |
    python3 -c 'import json, sys; j = json.load(sys.stdin); print(j["id"], j["created_at"], flush=True)' 2>/dev/null
  sleep 1
done
~~~

And `ops/recovery-report.py` compares that record with what the restored service returns:

<!-- file: ops/recovery-report.py -->
~~~python
"""Compare the writes a client saw acknowledged with what the restored service returns.

usage: recovery-report.py WRITES LOST_AT ENTRY_URL
WRITES has one "id created_at" line per acknowledged job; LOST_AT is the UTC
time the cluster was lost. Prints which writes survived, the RPO and the RTO.
"""

import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone


def when(text):
    return datetime.fromisoformat(text.strip().replace("Z", "+00:00"))


def status(url):
    try:
        with urllib.request.urlopen(url, timeout=4) as response:
            return response.status
    except urllib.error.HTTPError as exc:
        return exc.code


def main(writes_file, lost_file, entry):
    lost = when(open(lost_file).read())
    writes = [(int(i), when(t)) for i, t in (line.split() for line in open(writes_file) if line.strip())]
    found = [status(f"{entry}/jobs/{job}") == 200 for job, _ in writes]
    kept = sum(found)
    print(f"acknowledged before the loss: {len(writes)} (ids {writes[0][0]}-{writes[-1][0]})")
    print(f"present after the restore:    {kept}")
    if found != [True] * kept + [False] * (len(writes) - kept):
        print("GAP: a later write survived an earlier lost one")
        return 1
    if kept < len(writes):
        print(f"first lost: id {writes[kept][0]}, acknowledged at {writes[kept][1]:%H:%M:%S.%f}")
    newest = writes[kept - 1][1] if kept else None
    if newest:
        print(f"RPO: {(lost - newest).total_seconds():.1f} s "
              f"(newest surviving write {newest:%H:%M:%S.%f}, loss {lost:%H:%M:%S.%f})")
    print(f"RTO: {(datetime.now(timezone.utc) - lost).total_seconds():.0f} s from the loss to this read")
    return 0


if __name__ == "__main__":
    sys.exit(main(*sys.argv[1:]))
~~~

It asks the restored API for every acknowledged id, prints how many came back, and checks that the survivors are an unbroken prefix: losing the last few writes is the RPO, but a missing write *between* two surviving ones would mean the restore produced a history no client ever saw. The RPO is the time between the newest surviving write and the loss; the RTO is the time from the loss until the moment the report reads the restored service.

<!-- run: python3 -m py_compile ops/recovery-report.py && for script in ops/{write-loop,standby,mirror-images,base-backup,backup-store,lab-secrets}.sh; do bash -n "$script" || exit; done && sh -n chart/files/backup/store.sh -->

Before the drill, write a metadata value you'll look for afterwards, wait for the next log copies, and check that archiving has no failures and that a base backup exists. Only the leader's gateway accepts the write, so try all three as in lesson 04:

~~~bash
for i in 0 1 2; do kubectl -n delivery-steps port-forward pod/metadata-$i 1844$i:8443 >/dev/null 2>&1 & done; sleep 3
G=.lab/step-secrets/gateway
for i in 0 1 2; do printf 'metadata-%s: ' $i; curl -s --cacert $G/ca.crt --cert $G/writer.crt --key $G/writer.key https://127.0.0.1:1844$i/command -d '{"Op":"put","Key":"drill","Value":"written-before-the-loss"}'; echo; done
sleep 20; sh chart/files/backup/store.sh list metadata/
kubectl -n delivery-steps exec postgres-0 -c postgres -- psql -U switchyard -tAc "select failed_count, last_archived_wal, now() - last_archived_time as age from pg_stat_archiver"
sh chart/files/backup/store.sh list base/
kill %1 %2 %3
~~~

~~~text
$ for i in 0 1 2; do kubectl -n delivery-steps port-forward pod/metadata-$i 1844$i:8443 >/dev/null 2>&1 & done; sleep 3
$ for i in 0 1 2; do printf 'metadata-%s: ' $i; curl -s --cacert .lab/step-secrets/gateway/ca.crt --cert .lab/step-secrets/gateway/writer.crt --key .lab/step-secrets/gateway/writer.key https://127.0.0.1:1844$i/command -d '{"Op":"put","Key":"drill","Value":"written-before-the-loss"}'; echo; done
metadata-0: upstream unavailable
metadata-1: {"found":true,"value":"written-before-the-loss"}
metadata-2: upstream unavailable
$ sleep 20; sh chart/files/backup/store.sh list metadata/
2026-12-10T16:01:30.000Z 2330 metadata/metadata-0.klog
2026-12-10T16:01:26.000Z 1894 metadata/metadata-1.klog
2026-12-10T16:01:22.000Z 2876 metadata/metadata-2.klog
$ kubectl -n delivery-steps exec postgres-0 -c postgres -- psql -U switchyard -tAc "select failed_count, last_archived_wal, now() - last_archived_time as age from pg_stat_archiver"
0|000000010000000000000003|00:02:29.445698
$ sh chart/files/backup/store.sh list base/
2026-12-10T15:58:43.000Z 4113510 base/20261210T155840Z.tar.gz
~~~

- `metadata-1` was the leader and committed the value; the others answered `upstream unavailable` because a follower's gateway doesn't forward writes.
- All three copies are newer than the write.
- No archive failures. The last segment was archived two and a half minutes ago because nothing has been written since; that's fine, and it's why "age of the last segment" alone is a poor alert.

Start the client through the entry, let it run for a minute, then kill the node. `docker kill` sends SIGKILL to the node container: no shutdown, no final flush, the same as losing the power or the machine.

~~~bash
kubectl -n delivery-steps port-forward svc/frontend-entry 18080:8080 >/dev/null &
bash ops/write-loop.sh http://localhost:18080 > .lab/drill-writes.txt &
sleep 60
date -u +%Y-%m-%dT%H:%M:%S.%NZ | tee .lab/drill-lost-at
docker kill blueprint-delivery-control-plane
kill %2 %1
tail -2 .lab/drill-writes.txt
~~~

~~~text
$ kubectl -n delivery-steps port-forward svc/frontend-entry 18080:8080 >/dev/null &
$ bash ops/write-loop.sh http://localhost:18080 > .lab/drill-writes.txt &
$ sleep 60
$ date -u +%Y-%m-%dT%H:%M:%S.%NZ | tee .lab/drill-lost-at
2026-12-10T16:02:56.425242691Z
$ docker kill blueprint-delivery-control-plane
blueprint-delivery-control-plane
[1]-  Exit 1                  kubectl -n delivery-steps port-forward svc/frontend-entry 18080:8080 > /dev/null 2>&1
$ kill %2 %1
bash: line 13: kill: %1: no such job
$ tail -2 .lab/drill-writes.txt
[2]+  Terminated              bash ops/write-loop.sh http://localhost:18080 > .lab/drill-writes.txt
61 2026-12-10T16:02:54.834885Z
62 2026-12-10T16:02:55.889621Z
~~~

- The loss is at `16:02:56.425`. The last write the client saw acknowledged was job 62, at `16:02:55.89`.
- The port-forward died with the node (`Exit 1`), so `kill %1` found nothing to stop.

Cluster A is gone: its API server, its Pods and its volumes. From here, nothing may come from it.

### Step 9: Restore in a second cluster

The clock is running. Build the standby, point it at the registry and its mirror, and recreate the namespace, its admission label and its Secrets:

~~~bash
bash ops/standby.sh blueprint-standby 15119 blueprint-delivery-registry .lab/standby.kubeconfig
export KUBECONFIG="$PWD/.lab/standby.kubeconfig"
kubectl create namespace delivery-steps
kubectl label namespace delivery-steps pod-security.kubernetes.io/enforce=restricted
kubectl -n delivery-steps create secret generic backup-store \
  --from-file=.lab/backup/url --from-file=.lab/backup/access-key --from-file=.lab/backup/secret-key
bash ops/lab-secrets.sh delivery-steps "$PWD/.lab/step-secrets" >/dev/null 2>&1
~~~

~~~text
$ bash ops/standby.sh blueprint-standby 15119 blueprint-delivery-registry .lab/standby.kubeconfig
Creating cluster "blueprint-standby" ...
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
Set kubectl context to "kind-blueprint-standby"
You can now use your cluster with:

kubectl cluster-info --context kind-blueprint-standby --kubeconfig .lab/standby.kubeconfig

Thanks for using kind! 😊
standby cluster blueprint-standby pulls from blueprint-delivery-registry
$ export KUBECONFIG="$PWD/.lab/standby.kubeconfig"
$ kubectl create namespace delivery-steps
namespace/delivery-steps created
$ kubectl label namespace delivery-steps pod-security.kubernetes.io/enforce=restricted
namespace/delivery-steps labeled
$ kubectl -n delivery-steps create secret generic backup-store --from-file=.lab/backup/url --from-file=.lab/backup/access-key --from-file=.lab/backup/secret-key
secret/backup-store created
$ bash ops/lab-secrets.sh delivery-steps "$PWD/.lab/step-secrets" >/dev/null 2>&1
~~~

The standby existed about 30 seconds after the loss. `lab-secrets.sh` wrote the same database password and new certificates into the new cluster.

Verify both images before anything runs them, then install the chart with the same values file and the two restore switches:

~~~bash
for ref in $(grep -o 'localhost:15119/[a-z/]*@sha256:[a-f0-9]*' ops/values-lab.yaml | sort -u); do
  bash ops/verify-release.sh "$ref" .lab/signing/lab.pub 2>/dev/null
done
helm install delivery chart -n delivery-steps -f ops/values-lab.yaml \
  --set database.restore=true,metadata.restore=true
kubectl -n delivery-steps wait --for=condition=Ready pod/postgres-0 --timeout=600s
~~~

~~~text
$ for ref in $(grep -o 'localhost:15119/[a-z/]*@sha256:[a-f0-9]*' ops/values-lab.yaml | sort -u); do bash ops/verify-release.sh "$ref" .lab/signing/lab.pub 2>/dev/null; done
signature and SPDX attestation verified for localhost:15119/delivery@sha256:4d6e4b3fe0c1e9a73b3b55c0a70b10acca13c96d1c468f6f8190eee9ecd2e30c
signature and SPDX attestation verified for localhost:15119/postgres@sha256:a890a6146284f9ec94e6d5bfeb0144d2d15c2d48afb13ecd8f9b13dbb2e70c54
$ helm install delivery chart -n delivery-steps -f ops/values-lab.yaml --set database.restore=true,metadata.restore=true | grep -E "STATUS|REVISION"
STATUS: deployed
REVISION: 1
$ kubectl -n delivery-steps wait --for=condition=Ready pod/postgres-0 --timeout=600s
pod/postgres-0 condition met
~~~

The `grep` pulls every digest out of the values file, so what gets verified is exactly what gets deployed. PostgreSQL was ready 95 seconds after the loss.

Read what the restore did, first the init container, then PostgreSQL's recovery:

~~~bash
kubectl -n delivery-steps logs postgres-0 -c restore
kubectl -n delivery-steps logs postgres-0 -c postgres | grep -E "restored log|recovery|redo|last completed|timeline|ready to accept"
~~~

~~~text
$ kubectl -n delivery-steps logs postgres-0 -c restore
restored base/20261210T155840Z.tar.gz; WAL replay starts when PostgreSQL does
$ kubectl -n delivery-steps logs postgres-0 -c postgres | grep -E "restored log|recovery|redo|last completed|timeline|ready to accept"
2026-12-10 16:04:30.205 UTC [26] LOG:  starting backup recovery with redo LSN 0/2000028, checkpoint LSN 0/2000080, on timeline ID 1
2026-12-10 16:04:30.342 UTC [26] LOG:  restored log file "000000010000000000000002" from archive
2026-12-10 16:04:30.399 UTC [26] LOG:  starting archive recovery
2026-12-10 16:04:30.469 UTC [26] LOG:  redo starts at 0/2000028
2026-12-10 16:04:30.625 UTC [26] LOG:  restored log file "000000010000000000000003" from archive
2026-12-10 16:04:30.802 UTC [26] LOG:  restored log file "000000010000000000000004" from archive
2026-12-10 16:04:30.846 UTC [26] LOG:  completed backup recovery with redo LSN 0/2000028 and end LSN 0/2000120
2026-12-10 16:04:30.846 UTC [26] LOG:  consistent recovery state reached at 0/2000120
2026-12-10 16:04:30.847 UTC [1] LOG:  database system is ready to accept read-only connections
2026-12-10 16:04:30.995 UTC [26] LOG:  restored log file "000000010000000000000005" from archive
2026-12-10 16:04:31.143 UTC [26] LOG:  redo done at 0/500F478 system usage: CPU: user: 0.00 s, system: 0.01 s, elapsed: 0.67 s
2026-12-10 16:04:31.143 UTC [26] LOG:  last completed transaction was at log time 2026-12-10 16:02:42.243084+00
2026-12-10 16:04:31.311 UTC [26] LOG:  restored log file "000000010000000000000005" from archive
2026-12-10 16:04:31.430 UTC [26] LOG:  selected new timeline ID: 2
2026-12-10 16:04:31.566 UTC [26] LOG:  archive recovery complete
2026-12-10 16:04:31.578 UTC [24] LOG:  checkpoint starting: end-of-recovery immediate wait
2026-12-10 16:04:31.806 UTC [24] LOG:  checkpoint complete: wrote 18 buffers (0.1%); 0 WAL file(s) added, 0 removed, 4 recycled; write=0.021 s, sync=0.065 s, total=0.241 s; sync files=17, longest=0.015 s, average=0.004 s; distance=65536 kB, estimate=65536 kB; lsn=0/6000028, redo lsn=0/6000028
2026-12-10 16:04:31.825 UTC [1] LOG:  database system is ready to accept connections
~~~

- The init container found the newest base backup, the one from step 5, and unpacked it.
- PostgreSQL started from the base backup's redo point and fetched segments `…02` to `…05` through `restore_command`, one after another, until the store had no next segment. (Its log also has a `curl: (22) … 404` line for each segment and history file it asked for and didn't find; that's how it learns where the archive ends.)
- `last completed transaction was at log time 2026-12-10 16:02:42.243`: the newest commit that reached the store. Segment `…05` was closed by `archive_timeout` just after it, and everything committed in the next 14 seconds was in segment `…06`, open on the node that was killed.
- `selected new timeline ID: 2`: the restored database starts a new **timeline**, a new branch of history. Its WAL segments are named `00000002…`, so they can never be confused with segments the old primary wrote.
- Replay took under a second. The 95 seconds before it were the cluster, the install and the image pulls.

Now take a base backup in the new cluster **straight away**:

~~~bash
bash ops/base-backup.sh delivery-steps
~~~

~~~text
$ bash ops/base-backup.sh delivery-steps
NOTICE:  all required WAL segments have been archived
base backup 20261210T160436Z: 4115387 bytes
$ kubectl -n delivery-steps exec postgres-0 -c postgres -- psql -U switchyard -tAc "select last_archived_wal, failed_count from pg_stat_archiver"
000000020000000000000007.00000028.backup|0
~~~

The archiver's latest upload is the new backup's marker on timeline 2, and nothing failed. This isn't tidiness. Preparing this lesson found that after a restore, PostgreSQL ignores `archive_timeout` until its first timed checkpoint, five minutes later: in one run the standby took writes for almost four minutes, was then lost too, and had archived nothing but its timeline file. `pg_basebackup` asks for a checkpoint immediately, and from then on the 30-second switches work. It also means the next restore starts from this timeline instead of replaying the old one.

The voters:

~~~bash
kubectl -n delivery-steps rollout status statefulset/metadata --timeout=300s | tail -1
for i in 0 1 2; do kubectl -n delivery-steps logs metadata-$i -c restore; kubectl -n delivery-steps logs metadata-$i -c metad | grep -E "recovered|elected"; kubectl -n delivery-steps logs metadata-$i -c metad | grep applied | tail -1; done
~~~

~~~text
$ kubectl -n delivery-steps rollout status statefulset/metadata --timeout=300s | tail -1
partitioned roll out complete: 3 new pods have been updated...
$ for i in 0 1 2; do kubectl -n delivery-steps logs metadata-$i -c restore; kubectl -n delivery-steps logs metadata-$i -c metad | grep -E "recovered|elected"; kubectl -n delivery-steps logs metadata-$i -c metad | grep applied | tail -1; done
restored 2330 bytes from metadata-0
recovered peer=1 bytes=0
elected peer=1 term=39
applied peer=1 index=8 term=39 digest=19c26b7079213d889b07c2d6d890f82095019c42b2022ef6f97f09e482d04840
restored 2330 bytes from metadata-0
recovered peer=2 bytes=0
applied peer=2 index=8 term=39 digest=19c26b7079213d889b07c2d6d890f82095019c42b2022ef6f97f09e482d04840
restored 2330 bytes from metadata-0
recovered peer=3 bytes=0
applied peer=3 index=8 term=39 digest=19c26b7079213d889b07c2d6d890f82095019c42b2022ef6f97f09e482d04840
~~~

Each voter restored the same 2,330 bytes, `metadata-0`'s copy, and `recovered … bytes=0` means the copy ended on a whole record: nothing to truncate. Peer 1 won the first election, in term 39, carrying on from the copy's term instead of starting again at 1, and all three applied the same entry 8 with the same digest.

Wait for the rest, then read through the standby's entry. The report checks every acknowledged write:

~~~bash
kubectl -n delivery-steps rollout status deployment/jobs --timeout=300s
kubectl -n delivery-steps rollout status deployment/frontend-stable --timeout=300s
kubectl -n delivery-steps port-forward svc/frontend-entry 18080:8080 >/dev/null 2>&1 &
sleep 2; python3 ops/recovery-report.py .lab/drill-writes.txt .lab/drill-lost-at http://localhost:18080
~~~

~~~text
$ kubectl -n delivery-steps rollout status deployment/jobs --timeout=300s
deployment "jobs" successfully rolled out
$ kubectl -n delivery-steps rollout status deployment/frontend-stable --timeout=300s
deployment "frontend-stable" successfully rolled out
$ kubectl -n delivery-steps port-forward svc/frontend-entry 18080:8080 >/dev/null 2>&1 &
$ sleep 2; python3 ops/recovery-report.py .lab/drill-writes.txt .lab/drill-lost-at http://localhost:18080
acknowledged before the loss: 58 (ids 5-62)
present after the restore:    45
first lost: id 50, acknowledged at 16:02:43.270629
RPO: 14.2 s (newest surviving write 16:02:42.219488, loss 16:02:56.425242)
RTO: 114 s from the loss to this read
~~~

- The client had 58 jobs acknowledged during the minute. The first 45 are back, unbroken; jobs 50 to 62 are gone.
- **RPO 14.2 seconds**, inside the 60-second target: the gap between the newest commit in an archived segment and the loss. Run the drill again and it will differ, anywhere from almost nothing to about `archive_timeout` plus an upload, depending on where in the 30-second window the loss lands.
- **RTO 114 seconds**, far inside 15 minutes. It's honest only because you ran the commands one after another without stopping to read; in a real incident, deciding to fail over usually takes longer than doing it.

And the metadata value from before the loss, through the standby's gateway:

~~~bash
for i in 0 1 2; do kubectl -n delivery-steps port-forward pod/metadata-$i 1844$i:8443 >/dev/null 2>&1 & done; sleep 3
G=.lab/step-secrets/gateway
for i in 0 1 2; do printf 'metadata-%s: ' $i; curl -s --cacert $G/ca.crt --cert $G/reader.crt --key $G/reader.key https://127.0.0.1:1844$i/command -d '{"Op":"get","Key":"drill"}'; echo; done
kill %1 %2 %3 %4
~~~

~~~text
$ for i in 0 1 2; do kubectl -n delivery-steps port-forward pod/metadata-$i 1844$i:8443 >/dev/null 2>&1 & done; sleep 3
$ for i in 0 1 2; do printf 'metadata-%s: ' $i; curl -s --cacert .lab/step-secrets/gateway/ca.crt --cert .lab/step-secrets/gateway/reader.crt --key .lab/step-secrets/gateway/reader.key https://127.0.0.1:1844$i/command -d '{"Op":"get","Key":"drill"}'; echo; done
metadata-0: {"found":true,"value":"written-before-the-loss"}
metadata-1: upstream unavailable
metadata-2: upstream unavailable
~~~

The leader, now `metadata-0`, returned the value written before the loss. The client certificates are the new ones `lab-secrets.sh` issued for the standby; nothing about the old cluster's identity was needed.

### Step 10: Write the review

A drill is a game day with the failure chosen in advance, and it ends the same way Core 08's did: with a written, blameless review. Create `RECOVERY-REVIEW.md` in `~/blueprint/delivery` with these parts, each filled from your own capture:

- **Targets and results**: the RPO and RTO you set, and what the report measured.
- **Timeline** in UTC: the loss, the standby created, the install, PostgreSQL ready, the voters elected, the first successful read. Every row is a line you can point to in your terminal or a log.
- **Impact from the client's side**: how many acknowledged jobs were lost, and that the job ids after the newest survivor will be **issued again** to new jobs by the restored database's sequence. A client that kept id 61 now holds a reference to a different job.
- **What made the time**: which phase took longest. In the reference run it's the cluster and the image pulls, not the restore.
- **Follow-up actions**, each with what would show it's done.

The [reference review](../evidence/recovery-review.md) was written from the run captured in this lesson.

### Step 11: Fail back to your lab cluster

The drill is over. Delete the standby, and bring your lab cluster back:

~~~bash
kind delete cluster --name blueprint-standby
export KUBECONFIG="$PWD/.lab/kubeconfig"
docker start blueprint-delivery-control-plane
until kubectl get --raw /readyz >/dev/null 2>&1; do sleep 2; done; kubectl get --raw /readyz; echo
kubectl -n delivery-steps wait --for=condition=Ready pod/postgres-0 pod/metadata-0 pod/metadata-1 pod/metadata-2 --timeout=300s
kubectl -n delivery-steps exec postgres-0 -c postgres -- psql -U switchyard -tAc "select max(id) from jobs"
~~~

~~~text
$ kind delete cluster --name blueprint-standby
Deleting cluster "blueprint-standby" ...
Deleted nodes: ["blueprint-standby-control-plane"]
$ export KUBECONFIG="$PWD/.lab/kubeconfig"
$ docker start blueprint-delivery-control-plane
blueprint-delivery-control-plane
$ until kubectl get --raw /readyz >/dev/null 2>&1; do sleep 2; done; kubectl get --raw /readyz; echo
ok
$ kubectl -n delivery-steps wait --for=condition=Ready pod/postgres-0 pod/metadata-0 pod/metadata-1 pod/metadata-2 --timeout=300s
pod/postgres-0 condition met
pod/metadata-0 condition met
pod/metadata-1 condition met
pod/metadata-2 condition met
$ kubectl -n delivery-steps exec postgres-0 -c postgres -- psql -U switchyard -tAc "select max(id) from jobs"
62
~~~

The loop waits for `/readyz` because `kubectl wait` straight after `docker start` can fail with `Forbidden`: the API server answers before its authorization is loaded.

Cluster A comes back with **everything** it had when it was killed, including jobs 50 to 62, which the standby never received (`max(id)` is 62): its disk was never lost, only switched off. The standby's writes since the restore are gone with the standby. In a real incident you'd do the opposite: keep the standby as the new primary and rebuild the old site from it. Here, cluster A is your lab, and the rest of the curriculum continues on it.

One thing must not carry on: the archive. The store now holds two histories that diverged at the loss, timeline 1 up to the loss and the standby's timeline 2, and cluster A is about to continue timeline 1 from a point *after* the fork. A later restore that followed the newest timeline from A's backups would find a branch that isn't A's history. Start A's archive again on an empty store, and take a base backup at once:

~~~bash
docker rm -f blueprint-delivery-backup && docker volume rm blueprint-delivery-backup
bash ops/backup-store.sh blueprint-delivery-backup 18333 .lab/backup
bash ops/base-backup.sh delivery-steps
sh chart/files/backup/store.sh list | cut -c1-90
~~~

~~~text
$ docker rm -f blueprint-delivery-backup && docker volume rm blueprint-delivery-backup
blueprint-delivery-backup
blueprint-delivery-backup
$ bash ops/backup-store.sh blueprint-delivery-backup 18333 .lab/backup
backup store: http://blueprint-delivery-backup:8333/backups (from the host: http://127.0.0.1:18333/backups)
$ bash ops/base-backup.sh delivery-steps
NOTICE:  base backup done, waiting for required WAL segments to be archived
NOTICE:  all required WAL segments have been archived
base backup 20261210T160554Z: 4116310 bytes
$ sh chart/files/backup/store.sh list
2026-12-10T16:06:09.000Z 4116310 base/20261210T160554Z.tar.gz
2026-12-10T16:06:08.000Z 20896 wal/000000010000000000000006.gz
2026-12-10T16:06:08.000Z 242 wal/000000010000000000000007.00000028.backup.gz
2026-12-10T16:06:08.000Z 16506 wal/000000010000000000000007.gz
~~~

- The keys in `.lab/backup/` are reused, so the Secret in `delivery-steps` still works.
- `waiting for required WAL segments to be archived`: segment `…06`, the one that was open when the node died, had been failing to archive while the store was down, and went up as soon as the store was back. (`pg_stat_archiver` counted those failures.)
- There are no voter copies yet. Each sidecar uploads again within 5 minutes, or at once if a voter's log changes.

### Step 12: The gate

Lesson 10 ended with the unit's gate; it now ends here, with the same drill added, run in its own namespace and with its own bucket, and checked against both numbers. The [offline part](../gate/run.sh) adds rendering checks: archiving and restore commands present, a log-copy sidecar, and exactly one restore source shared by every voter.

The [live gate](../gate/live.py) takes one more argument, the PostgreSQL image's digest, and reads the store's details from `.lab/backup/`. After lesson 10's checks it takes a base backup, writes a marker job and a metadata value, waits for the voters' log copies to be newer than that write, and starts a writer. Forty seconds later it kills the cluster's node, builds `blueprint-delivery-standby` with `ops/standby.sh`, restores the namespace there, and reads everything back. Whatever happens, it deletes the standby and starts your cluster again.

Run the offline gate:

~~~bash
SWITCHYARD_DELIVERY_PROMTOOL=1 bash "$blueprint/3-tracks/shared-units/kubernetes-and-delivery/gate/run.sh" "$PWD"
~~~

<!-- run: bash "$BLUEPRINT_ROOT/3-tracks/shared-units/kubernetes-and-delivery/gate/run.sh" "$PWD" -->

~~~text
$ SWITCHYARD_DELIVERY_PROMTOOL=1 bash "$blueprint/3-tracks/shared-units/kubernetes-and-delivery/gate/run.sh" "$PWD" 2>&1 | grep -vE "^(=== RUN|--- PASS|PASS|ok |\?)"
==> Linting chart
[INFO] Chart.yaml: icon is recommended

1 chart(s) linted, 0 chart(s) failed
chart rendered durable storage, peer discovery, observability, and scoped worker scaling
chart rendered WAL archiving, voter log copies, and a restore that seeds every voter
promotion check kept stable unchanged when candidate readiness failed
FAIL unready candidate changed stable
negative control: caught a promotion script that bypassed readiness
  SUCCESS
~~~

- `[INFO] Chart.yaml: icon is recommended` is Helm's lint being thorough about chart metadata; it isn't a failure.
- The new line, `chart rendered WAL archiving, voter log copies, and a restore that seeds every voter`, rendered the chart with every backup and restore switch on.
- `promotion check kept stable unchanged when candidate readiness failed` is the real `promote.sh`, run against a fake `kubectl` whose candidate never becomes ready.
- `FAIL unready candidate changed stable` **is supposed to appear**. It's the same test run against a copy of `promote.sh` with the readiness wait deleted, and the next line, `negative control: caught a promotion script that bypassed readiness`, confirms the gate saw it fail. A check that can't fail proves nothing.
- `SUCCESS` at the end is promtool passing the alert rule tests from lesson 08.

Then the release and its fixtures, as lesson 10 had them, and the live gate:

~~~bash
bash ops/ci-release.sh switchyard-delivery:release localhost:15119/delivery:release \
  .lab/signing/lab.key .lab/signing/lab.pub .lab/release.ref
for variant in candidate unsigned; do
  printf "FROM switchyard-delivery:release\nLABEL io.switchyard.lab.fixture=%s\n" "$variant" |
    docker build -q --provenance=false -t "switchyard-delivery:$variant" - >/dev/null
  bash ops/publish.sh "switchyard-delivery:$variant" "localhost:15119/delivery:$variant" 2>/dev/null > ".lab/$variant.ref"
done
bash ops/sign.sh "$(cat .lab/candidate.ref)" .lab/signing/lab.key 2>/dev/null
~~~

~~~text
$ bash ops/ci-release.sh switchyard-delivery:release localhost:15119/delivery:release .lab/signing/lab.key .lab/signing/lab.pub .lab/release.ref 2>&1 | grep -E "^signature" ; cat .lab/release.ref
signature and SPDX attestation verified for localhost:15119/delivery@sha256:4d6e4b3fe0c1e9a73b3b55c0a70b10acca13c96d1c468f6f8190eee9ecd2e30c
localhost:15119/delivery@sha256:4d6e4b3fe0c1e9a73b3b55c0a70b10acca13c96d1c468f6f8190eee9ecd2e30c
$ for variant in candidate unsigned; do printf "FROM switchyard-delivery:release\nLABEL io.switchyard.lab.fixture=%s\n" "$variant" | docker build -q --provenance=false -t "switchyard-delivery:$variant" - >/dev/null; bash ops/publish.sh "switchyard-delivery:$variant" "localhost:15119/delivery:$variant" 2>/dev/null > ".lab/$variant.ref"; done; bash ops/sign.sh "$(cat .lab/candidate.ref)" .lab/signing/lab.key 2>/dev/null; cat .lab/candidate.ref .lab/unsigned.ref
localhost:15119/delivery@sha256:69e4d6a2511dcf18dabb49a1e413968f4f497fe08227333de5d7332e42890a4b
localhost:15119/delivery@sha256:797ff6967b3f1292e61f085f6bd6c781caabde460fe7e163cceef656d94c7b1a
~~~

The release digest is the same as the one deployed since lesson 09: the same source and base image give byte-identical layers. Then the gate, with the PostgreSQL digest as the new argument:

~~~bash
time python3 "$blueprint/3-tracks/shared-units/kubernetes-and-delivery/gate/live.py" \
  --stable "$(cat .lab/release.ref)" --candidate "$(cat .lab/candidate.ref)" \
  --unsigned "$(cat .lab/unsigned.ref)" --public-key .lab/signing/lab.pub \
  --postgres "$(cat .lab/postgres.ref)"
~~~

~~~text
$ time python3 "$blueprint/3-tracks/shared-units/kubernetes-and-delivery/gate/live.py" --stable "$(cat .lab/release.ref)" --candidate "$(cat .lab/candidate.ref)" --unsigned "$(cat .lab/unsigned.ref)" --public-key .lab/signing/lab.pub --postgres "$(cat .lab/postgres.ref)"
release: verified signature and SPDX attestation; unsigned digest refused
identity: both stable Pods reported the verified manifest digest
Grafana: the provisioned delivery dashboard was readable
baseline: jobs and metadata clients saw committed state
controller: durable backlog drove scale-up; RBAC denied Deployment edits
tracing: Collector received the stable frontend span as a child of the entry span
canary: candidate was running and unready; promotion stopped and stable served the original job
alert: canary fired while stable stayed healthy
rollback: restored the known digest and cleared the canary alert
durability: replacement voter reused its claim and applied the committed prefix
Pod Security: rejected a root-user fixture at admission
entry path allowed
curl: (28) Connection timed out after 4002 milliseconds
direct access timed out
backup: base backup taken, WAL archived, voter log copies current
loss: killed blueprint-delivery after 80 acknowledged writes
restore: 22 of 80 acknowledged writes survived, with no gaps; metadata value intact
RPO: 29.8 s of acknowledged writes lost (target 60 s)
RTO: standby served the marker job 98 s after the loss (target 900 s)
failback: deleted blueprint-delivery-standby; blueprint-delivery is running again

real	5m20.401s
user	0m27.694s
sys	0m15.722s
~~~

- The first lines are lesson 10's gate, unchanged: the signed release and the refused unsigned one (06), digests on the running Pods (06), the dashboard (08), committed state (03, 04), the scaler and its RBAC (09), the trace (07), the contained canary, its alert and the rollback (05, 06, 08), the voter's claim (04), and admission and network policy (10). `curl: (28) Connection timed out` followed by `direct access timed out` is the gate's own client being blocked from the jobs API.
- Then this lesson. The gate's writer submits every half second, so it had 80 writes acknowledged in 40 seconds; 22 survived, as an unbroken prefix, and the metadata value came back.
- `RPO: 29.8 s`: this loss landed near the end of a 30-second archive window, close to the worst case for `archive_timeout=30s`. The drill in step 8 landed 14 seconds in. Both are inside 60 seconds; that margin is why the target is twice the timeout.
- `RTO: … 98 s`, then the standby was deleted and your cluster started again. The whole gate took five and a half minutes. It deleted its namespace at the end; its bucket, named after the namespace, stays in the store, so you can list what the drill archived.

## Break it

The restore gave all three voters the same copy. It looks wasteful: Raft replicates, so why not restore one voter and let the leader fill in the two empty ones?

Because two empty voters are a **majority**. Raft's election rule says a voter grants its vote only to a candidate whose log is at least as up to date as its own, and an empty log is as up to date as another empty log. If the two empty voters time out before the restored one is reachable, they can elect each other, commit a first entry, and apply it, all without ever seeing the history.

Try it in a scratch namespace of your lab cluster, with a copy of the chart whose restore container leaves every voter but `metadata-0` empty:

~~~bash
cp -r chart /tmp/one-voter
sed -i 's|^\(          if \[ -s /data/raft.klog \].*\)$|\1\n          [ "${HOSTNAME##*-}" = 0 ] \|\| { echo "left empty"; exit 0; }|' \
  /tmp/one-voter/templates/metadata.yaml
kubectl create namespace one-voter
kubectl -n one-voter create secret generic backup-store \
  --from-file=.lab/backup/url --from-file=.lab/backup/access-key --from-file=.lab/backup/secret-key
bash ops/lab-secrets.sh one-voter "$PWD/.lab/one-voter-secrets" >/dev/null 2>&1
~~~

Then restore six times, each time printing who was elected and what each voter applied at index 1, and starting over with empty claims. The trial voters mustn't upload copies of their own, or they'd overwrite your lab's copies in the store, so `logCopies` is off:

~~~bash
for t in 1 2 3 4 5 6; do
  helm install one-voter /tmp/one-voter -n one-voter -f ops/values-lab.yaml \
    --set database.enabled=false,observability.enabled=false,scaler.enabled=false,metadata.logCopies=false,metadata.restore=true >/dev/null
  kubectl -n one-voter rollout status statefulset/metadata --timeout=180s >/dev/null; sleep 5
  echo "trial $t"
  for i in 0 1 2; do kubectl -n one-voter logs metadata-$i -c metad | grep -E "elected|index=1 " | sed "s/^/  /"; done
  helm uninstall one-voter -n one-voter >/dev/null; kubectl -n one-voter delete pvc --all >/dev/null
done
~~~

~~~text
$ for t in 1 2 3 4 5 6; do helm install one-voter /tmp/one-voter -n one-voter -f ops/values-lab.yaml --set database.enabled=false,observability.enabled=false,scaler.enabled=false,metadata.logCopies=false,metadata.restore=true >/dev/null; kubectl -n one-voter rollout status statefulset/metadata --timeout=180s >/dev/null; sleep 5; echo "trial $t"; for i in 0 1 2; do kubectl -n one-voter logs metadata-$i -c metad | grep -E "elected|index=1 " | sed "s/^/  /"; done; helm uninstall one-voter -n one-voter >/dev/null; kubectl -n one-voter delete pvc --all >/dev/null; done
trial 1
  elected peer=1 term=124
  applied peer=1 index=1 term=3 digest=a514b4ff7acf760ba95427d6a6cac823c1cb6865cbffae9a3385b87ec46c6863
  elected peer=2 term=1
  applied peer=2 index=1 term=1 digest=52062ba771ca0f80b9f2898313e9471466cb60fcf6cebbca1b7f8f23d962d28e
  applied peer=3 index=1 term=1 digest=52062ba771ca0f80b9f2898313e9471466cb60fcf6cebbca1b7f8f23d962d28e
trial 2
  elected peer=1 term=124
  applied peer=1 index=1 term=3 digest=a514b4ff7acf760ba95427d6a6cac823c1cb6865cbffae9a3385b87ec46c6863
  applied peer=2 index=1 term=3 digest=a514b4ff7acf760ba95427d6a6cac823c1cb6865cbffae9a3385b87ec46c6863
  applied peer=3 index=1 term=3 digest=a514b4ff7acf760ba95427d6a6cac823c1cb6865cbffae9a3385b87ec46c6863
trial 3
  elected peer=1 term=124
  applied peer=1 index=1 term=3 digest=a514b4ff7acf760ba95427d6a6cac823c1cb6865cbffae9a3385b87ec46c6863
  applied peer=2 index=1 term=3 digest=a514b4ff7acf760ba95427d6a6cac823c1cb6865cbffae9a3385b87ec46c6863
  applied peer=3 index=1 term=3 digest=a514b4ff7acf760ba95427d6a6cac823c1cb6865cbffae9a3385b87ec46c6863
trial 4
  elected peer=1 term=124
  applied peer=1 index=1 term=3 digest=a514b4ff7acf760ba95427d6a6cac823c1cb6865cbffae9a3385b87ec46c6863
  applied peer=2 index=1 term=3 digest=a514b4ff7acf760ba95427d6a6cac823c1cb6865cbffae9a3385b87ec46c6863
  applied peer=3 index=1 term=3 digest=a514b4ff7acf760ba95427d6a6cac823c1cb6865cbffae9a3385b87ec46c6863
trial 5
  elected peer=1 term=124
  applied peer=1 index=1 term=3 digest=a514b4ff7acf760ba95427d6a6cac823c1cb6865cbffae9a3385b87ec46c6863
  applied peer=2 index=1 term=3 digest=a514b4ff7acf760ba95427d6a6cac823c1cb6865cbffae9a3385b87ec46c6863
  applied peer=3 index=1 term=3 digest=a514b4ff7acf760ba95427d6a6cac823c1cb6865cbffae9a3385b87ec46c6863
trial 6
  elected peer=1 term=124
  applied peer=1 index=1 term=3 digest=a514b4ff7acf760ba95427d6a6cac823c1cb6865cbffae9a3385b87ec46c6863
  applied peer=2 index=1 term=1 digest=52062ba771ca0f80b9f2898313e9471466cb60fcf6cebbca1b7f8f23d962d28e
  elected peer=3 term=1
  applied peer=3 index=1 term=1 digest=52062ba771ca0f80b9f2898313e9471466cb60fcf6cebbca1b7f8f23d962d28e
~~~

- In trials 2 to 5 the restored voter, peer 1, won in term 124 and the other two applied the real history's first entry, digest `a514b4…`, which was written in term 3.
- In trials 1 and 6 the two empty voters elected each other in **term 1**, before peer 1 reached them, and both applied a **different** entry at index 1, digest `52062b…`: the new leader's own first entry. Two of three voters now have a state machine that disagrees with the history at its very first entry. A client talking to that leader in those seconds would read an empty store, and a write it acknowledged would later vanish when the restored voter took over.
- The restored voter usually wins eventually, because its term is far higher. "Usually, eventually" is not a property you want from the thing that holds your configuration.

Clean up:

~~~bash
kubectl delete namespace one-voter
rm -rf /tmp/one-voter .lab/one-voter-secrets
~~~

etcd's documented restore does what this lesson's chart does: every member is restored from the same snapshot, so no majority can exist that hasn't seen the history.

## Check it

1. Which parts of Switchyard did this lesson back up, and why nothing else?
2. What is the RPO of five-minute `pg_dump`s, and what bounds the RPO with WAL archiving?
3. Why does the restored database need the old password, while the certificates could be reissued?
4. The log-copy sidecar uploads a file that may be half-written. Why is the restore still safe?
5. Why must every voter start from the same copy?
6. Your report showed the RPO and RTO. Which one did image pulls affect, and how did this lesson remove that dependency?
7. Why does a base backup straight after a restore matter for the *next* loss?
8. After failing back, why start cluster A's archive on an empty store?

<details>
<summary>Answers</summary>

1. PostgreSQL's data and the voters' logs: the only state the pipeline can't produce again. Objects come from the chart and the values file, images from the registry, Secrets from `.lab/`.
2. Up to five minutes plus the time to run and upload the next dump. With archiving, the segment still open on the lost node: at most about `archive_timeout` (30 s) plus the upload.
3. PostgreSQL stores the role's password inside the data you restored; the Secret must match it. Nothing in the backups depends on the certificates, so new valid ones work.
4. The copy is a crash image of an append-only log, and the log's recovery checks every record and truncates a torn tail, exactly as after a power cut.
5. Two empty voters are a majority that can elect a leader and commit entries without the history; the restored voter's entries would then conflict with what they applied.
6. The RTO. The kubelet pulls one image at a time, so Docker Hub pulls delayed everything. The standby pulls from the lab registry, including a mirror of the Hub images, made before the loss.
7. Until its first timed checkpoint, the restored PostgreSQL doesn't honour `archive_timeout`, so its writes would stay on the node for up to five minutes. The base backup forces a checkpoint and starts the next restore on the new timeline.
8. The store holds the standby's timeline, which forked from A's history at the loss. A continues its own timeline past that point, and a future restore that followed the newest timeline would replay a branch that isn't A's history.

</details>

This proves that Switchyard can lose its whole cluster and come back in another one from signed images, a values file, a secret store and two kinds of backup, and it measures how much was lost and how long it took. It doesn't prove a region-level recovery on a cloud: that's the [AWS cloud exercise's recovery section](../../aws-and-terraform/cloud-exercise.md#recover-in-another-region), where the database and images are replicated to a second region and restored there.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `UPGRADE FAILED: … nil pointer evaluating interface {}.image` | `--reuse-values` kept the old chart's defaults, which have no `backup:` section | Upgrade with `-f ops/values-lab.yaml` (or `--reset-then-reuse-values`) |
| `cannot patch "migrate" with kind Job: … field is immutable` | `database.image` changed and the old `migrate` Job still exists | `kubectl -n delivery-steps delete job migrate`, then upgrade again |
| `pg_stat_archiver` shows `failed_count` rising | `archive_command` fails: wrong keys, store down, network policy | `kubectl -n delivery-steps logs postgres-0 \| grep -B2 "archive command failed"`; check the store is running and the Secret matches `.lab/backup/` |
| The restore init container says `no base backup in the store` | No base backup was ever taken, or the store was recreated afterwards | Take one with `ops/base-backup.sh` while the database is still up; without it there is nothing to restore |
| Restored jobs API crashes with `password authentication failed` | The Secret in the standby has a new password | Run the new `ops/lab-secrets.sh` against the same `.lab/step-secrets`; it keeps `db-password` |
| Standby Pods wait in `ContainerCreating` for minutes | Images are coming from Docker Hub one at a time | Mirror them first (step 7) and create the standby with `ops/standby.sh` |
| No voter logs `elected` after the restore | Expired certificates, or the voters restored different copies | `openssl x509 -enddate -noout -in .lab/step-secrets/peers/0.crt`; check each voter's `restore` log names the same source |
| `kubectl` returns `Forbidden` straight after `docker start` | The API server answers before its authorization is loaded | Wait until `kubectl get --raw /readyz` prints `ok`, then retry |
| The gate's identity check fails | The node already holds the same image under a name you gave it with `kind load` (for example `switchyard-delivery:full`), so it reports that name instead of the registry digest | Deploy lesson 09's image from the registry, as shown there. If you did `kind load` it, recreate the cluster (lesson 00, then `ops/registry.sh` again) before the gate. Don't remove the image with `crictl rmi`: the node then can't start it at all |
| The gate fails with `select a disposable kind context` | `KUBECONFIG` points at another cluster | `export KUBECONFIG="$PWD/.lab/kubeconfig"` |

Read more: PostgreSQL documentation, [Continuous archiving and point-in-time recovery](https://www.postgresql.org/docs/17/continuous-archiving.html); etcd, [Disaster recovery](https://etcd.io/docs/v3.6/op-guide/recovery/); Google SRE book, [Data integrity](https://sre.google/sre-book/data-integrity/).
