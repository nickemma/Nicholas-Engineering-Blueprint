# 03 Deploy the jobs path with persistent storage

> Shared unit: Kubernetes and delivery · Time: ~5 h · Builds on: 02

## The problem

Lesson 01 ended with a lost job: the Pod was replaced, and job 1 was gone. Kubernetes is very good at replacing processes, and a replaced process starts empty. Anything worth keeping has to live somewhere that outlasts the Pod.

Core 03 already solved this on one machine: jobs live in PostgreSQL, on a Docker volume, with the schema created by a migration step before the API starts, and the database password in a file Compose passes in. Each of those pieces needs a Kubernetes form:

- **The disk.** PostgreSQL's data must survive its own Pod being replaced, so it can't live inside the container.
- **The schema.** Something must run the migrations once, against the right database, before anyone relies on the tables.
- **The password.** The API and the database must both know it, and it mustn't be written into the chart or the image.
- **The order.** In Compose, `depends_on` sequenced start-up. Kubernetes starts everything at once. Something has to cope with the API starting before the database is ready.

## The mental model

~~~text
Secret switchyard-db {password, url} ──▶ env of postgres, migrate, and the jobs API

StatefulSet postgres ──▶ Pod postgres-0 ──▶ claim data-postgres-0 ──▶ a volume on the node
                              ▲ replaced Pod gets the SAME claim back
Service postgres ──▶ postgres-0

Job migrate: wait for postgres ──▶ psql -f migrate.sql (from ConfigMap migrations) ──▶ Completed

jobs API: start ──▶ can't reach PostgreSQL? exit ──▶ kubelet restarts it ──▶ … ──▶ ready
~~~

A **PersistentVolumeClaim** (PVC) is a request for storage: "512 MiB, writable by one node". The cluster satisfies it with a **PersistentVolume**, a real piece of disk, made on demand by a **StorageClass** (kind's `standard` class makes a directory on the node). A Pod mounts the claim, not the disk, so a new Pod can mount the same claim and find the same files.

A **StatefulSet** is the controller for that: unlike a Deployment, its Pods have fixed names (`postgres-0`) and each gets its own claim from a template (`data-postgres-0`), which it keeps through every replacement.

A **Job** runs a Pod until it succeeds once, then stops: the right shape for a migration.

A **Secret** holds sensitive values. Pods read them as environment variables or files; the chart refers to them only by name.

## The pattern

**Keep state on claims that outlive Pods, run one-time setup as a Job, pass credentials by Secret name, and let start-up order sort itself out through retries.** Nothing in the chart says "start PostgreSQL first". The API exits if the database isn't there, the kubelet restarts it with a growing delay, and within seconds of the database and its schema being ready, the API is too. Treat "the migration completed" and "a client request worked" as two separate checks.

## Build it

### Step 1: Reuse Core 03's migrations

The schema already exists, in Core 03's `jobs/db/`. Rather than copy it by hand, a script stages it into the chart, so the chart always ships whatever Core 03 has.

Create `ops/stage-db.sh`:

<!-- file: ops/stage-db.sh -->
~~~bash
#!/usr/bin/env bash
set -euo pipefail
mkdir -p chart/files/db/migrations
cp jobs/db/migrate.sql chart/files/db/
cp jobs/db/migrations/*.sql chart/files/db/migrations/
~~~

It copies `migrate.sql` (the entry point, which runs each migration in turn) and the numbered migration files into `chart/files/db/`. Helm can read files under a chart's directory, so the chart can turn them into a ConfigMap. Run it whenever Core 03's migrations change; the gate runs it too.

### Step 2: The database, its claim and the migration

Create `chart/templates/database.yaml`:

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
      containers:
      - name: postgres
        image: {{ .Values.database.image | quote }}
        securityContext: {{- include "delivery.security" . | nindent 10 }}
        env:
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
        volumeMounts: [{name: data, mountPath: /var/lib/postgresql/data}]
        resources:
          requests: {cpu: 100m, memory: 64Mi}
          limits: {memory: 512Mi}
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

Everything is inside `{{- if .Values.database.enabled }}`, which is why lessons 01 and 02 ran without it. Four objects:

**The `migrations` ConfigMap.** `.Files.Glob "files/db/**"` finds every staged SQL file, and `.AsConfig` turns them into ConfigMap data, one key per file. A ConfigMap is like a Secret for values that aren't sensitive. Keys can't contain `/`, so `migrations/001_jobs.sql` becomes the key `001_jobs.sql`.

**The `postgres` Service** gives the database a name, `postgres`, on port 5432.

**The `postgres` StatefulSet:**

- `serviceName: postgres` ties the StatefulSet to its Service, which gives each Pod a stable DNS name too (lesson 04 relies on that).
- The Pod runs as user and group 999, the `postgres` user inside the official image, not as root, with `fsGroup: 999` so the mounted volume is writable by that group.
- `POSTGRES_USER` and `POSTGRES_DB` create the `switchyard` user and database the first time the data directory is empty. `PGDATA` puts the data in a subdirectory of the mount, because PostgreSQL refuses to initialise a directory that isn't empty, and some volumes contain a `lost+found` directory.
- `POSTGRES_PASSWORD` comes from the Secret named in values, key `password`.
- The readiness probe runs `pg_isready` *inside* the container: an `exec` probe, rather than HTTP.
- `volumeClaimTemplates` is the important part. For each Pod, the StatefulSet makes a claim named `<template>-<pod>`, here `data-postgres-0`, asking for 512 MiB, `ReadWriteOnce` (writable from one node at a time). The container mounts it at PostgreSQL's data path.

**The `migrate` Job:**

- `restartPolicy: OnFailure`: if the migration fails, retry it in the same Pod. `activeDeadlineSeconds: 150` gives up after 150 s in total rather than retrying for ever.
- It uses the `postgres` image only for its `psql` and `pg_isready` programs.
- The script first waits for the database (`until pg_isready …`), then runs `migrate.sql` with `ON_ERROR_STOP=1`, so any SQL error fails the Job. `exec` replaces the shell with `psql`, so `psql`'s exit status is the Job's.
- The password reaches `psql` through `PGPASSWORD`, from the same Secret.
- The volume maps ConfigMap keys back into the layout `migrate.sql` expects: `migrate.sql` at the top, and each numbered file under `migrations/`. The `range` loops over the staged files so a new migration is included automatically.

### Step 3: Lab secrets

The Secret has to exist before the chart is installed, and its contents must never be in the chart. A script generates them into a private directory and creates the Secrets from the files. It also makes the certificates lesson 04 needs, so you run it once per namespace.

Create `ops/lab-secrets.sh`:

<!-- file: ops/lab-secrets.sh -->
~~~bash
#!/usr/bin/env bash
set -euo pipefail
umask 077
namespace=$1
out=$2
domain=${3:-cluster.local}
mkdir -m 700 "$out"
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
password=$(openssl rand -hex 18)
printf '%s' "$password" > "$out/db-password"
printf 'postgres://switchyard:%s@postgres:5432/switchyard?sslmode=disable' "$password" > "$out/db-url"
kubectl -n "$namespace" create secret generic switchyard-db \
  --from-file=password="$out/db-password" --from-file=url="$out/db-url"
kubectl -n "$namespace" create secret generic switchyard-gateway \
  --from-file="$out/gateway/ca.crt" --from-file="$out/gateway/gateway.crt" --from-file="$out/gateway/gateway.key"
kubectl -n "$namespace" create secret generic switchyard-peers --from-file="$out/peers/ca.crt" \
  --from-file="$out/peers/0.crt" --from-file="$out/peers/0.key" \
  --from-file="$out/peers/1.crt" --from-file="$out/peers/1.key" \
  --from-file="$out/peers/2.crt" --from-file="$out/peers/2.key"
~~~

- `umask 077` and `mkdir -m 700` make every file and directory it creates readable only by you.
- `core/ops/pki.sh`, from Core 08, makes the gateway's certificate authority and its server and client certificates (`reader`, `writer`), as in that module.
- Then a **second**, separate certificate authority for the Raft peers, and one certificate per voter, `metadata-0` to `metadata-2`. Each names its peer two ways: a DNS name (`metadata-0.metadata.NAMESPACE.svc.cluster.local`) and a URI (`urn:switchyard:peer:1`). Lesson 04 explains why both.
- A random database password (`openssl rand -hex 18`: 36 hex characters), and the full connection URL built from it, pointing at the `postgres` Service.
- Three Secrets: `switchyard-db` (password and URL), `switchyard-gateway`, and `switchyard-peers`. `--from-file` makes each file one key, named after the file.

Run it:

~~~bash
bash ops/lab-secrets.sh delivery-steps "$PWD/.lab/step-secrets"
kubectl -n delivery-steps get secrets
kubectl -n delivery-steps get secret switchyard-db -o jsonpath="{.data}" | cut -c1-60; echo ...
~~~

~~~text
$ bash ops/lab-secrets.sh delivery-steps "$PWD/.lab/step-secrets"
Certificate request self-signature ok
subject=CN = gateway
Certificate request self-signature ok
subject=CN = reader
Certificate request self-signature ok
subject=CN = writer
Certificate request self-signature ok
subject=CN = metadata-0
Certificate request self-signature ok
subject=CN = metadata-1
Certificate request self-signature ok
subject=CN = metadata-2
secret/switchyard-db created
secret/switchyard-gateway created
secret/switchyard-peers created
$ kubectl -n delivery-steps get secrets
NAME                             TYPE                 DATA   AGE
sh.helm.release.v1.delivery.v1   helm.sh/release.v1   1      4s
switchyard-db                    Opaque               2      0s
switchyard-gateway               Opaque               3      0s
switchyard-peers                 Opaque               7      0s
$ kubectl -n delivery-steps get secret switchyard-db -o jsonpath="{.data}" | cut -c1-60; echo ...
{"password":"ZmU3Y2M4MDc3ZDg4ODU2ZWM0YTIxOTQ0YzJhMDRkZDY3M2Z
...
~~~

(OpenSSL also prints lines of dots and pluses while it generates keys; they're left out here.) Three Secrets with 2, 3 and 7 keys. The `sh.helm.release.v1.delivery.v1` Secret is Helm's own: it stores each release revision in the namespace, which is how `helm rollback` knows what to go back to.

The last command is a warning. A Secret's values are only **base64-encoded**, not encrypted: anyone allowed to read Secrets in this namespace can decode the password in one step. Secrets keep credentials out of charts and images, and access to them is controlled by permissions (lesson 10). The private keys for the certificate authorities stay in `.lab/step-secrets` and never enter the cluster.

### Step 4: Install with the database

~~~bash
bash ops/stage-db.sh
helm upgrade --install delivery chart -n delivery-steps --set image=switchyard-delivery:frontend --set database.enabled=true
kubectl -n delivery-steps get pods -l "app in (jobs,postgres,migrate,worker)"
~~~

~~~text
$ helm upgrade --install delivery chart -n delivery-steps --set image=switchyard-delivery:frontend --set database.enabled=true | grep -E "STATUS|REVISION"
STATUS: deployed
REVISION: 2
$ kubectl -n delivery-steps get pods -l "app in (jobs,postgres,migrate,worker)"
NAME                      READY   STATUS             RESTARTS     AGE
jobs-77476d4697-bkkjz     0/1     CrashLoopBackOff   1 (5s ago)   6s
migrate-dgxlf             1/1     Running            0            7s
postgres-0                0/1     Running            0            7s
worker-84b4fbcbf6-xz96v   1/1     Running            0            12s
~~~

Six seconds in, everything has started at once, and the API is already in `CrashLoopBackOff`: it started, couldn't reach PostgreSQL, and exited. The migration Job is running (waiting for the database), and `postgres-0` is running but not yet ready. (The `frontendStartupDelay` setting from lesson 02 isn't repeated here, so the frontends are back to no delay.)

Wait for the migration, then the API:

~~~bash
kubectl -n delivery-steps wait --for=condition=complete job/migrate --timeout=150s
kubectl -n delivery-steps rollout status deploy/jobs --timeout=120s
kubectl -n delivery-steps get pods -l "app in (jobs,postgres,migrate,worker)"
kubectl -n delivery-steps logs deploy/jobs --previous | tail -1
kubectl -n delivery-steps logs job/migrate | tail -4
kubectl -n delivery-steps get pvc,pv
~~~

~~~text
$ kubectl -n delivery-steps wait --for=condition=complete job/migrate --timeout=150s
job.batch/migrate condition met
$ kubectl -n delivery-steps rollout status deploy/jobs --timeout=120s
Waiting for deployment "jobs" rollout to finish: 0 of 1 updated replicas are available...
deployment "jobs" successfully rolled out
$ kubectl -n delivery-steps get pods -l "app in (jobs,postgres,migrate,worker)"
NAME                      READY   STATUS      RESTARTS      AGE
jobs-77476d4697-bkkjz     1/1     Running     2 (12s ago)   13s
migrate-dgxlf             0/1     Completed   0             14s
postgres-0                1/1     Running     0             14s
worker-84b4fbcbf6-xz96v   1/1     Running     0             19s
$ kubectl -n delivery-steps logs deploy/jobs --previous | tail -1
cannot reach PostgreSQL during startup
$ kubectl -n delivery-steps logs job/migrate | tail -4
INSERT 0 1
CREATE SEQUENCE
INSERT 0 1
COMMIT
$ kubectl -n delivery-steps get pvc,pv
NAME                                    STATUS   VOLUME                                     CAPACITY   ACCESS MODES   STORAGECLASS   VOLUMEATTRIBUTESCLASS   AGE
persistentvolumeclaim/data-postgres-0   Bound    pvc-0c69e31a-3aba-466d-b67c-b51d35a39930   512Mi      RWO            standard       <unset>                 14s

NAME                                                        CAPACITY   ACCESS MODES   RECLAIM POLICY   STATUS   CLAIM                            STORAGECLASS   VOLUMEATTRIBUTESCLASS   REASON   AGE
persistentvolume/pvc-0c69e31a-3aba-466d-b67c-b51d35a39930   512Mi      RWO            Delete           Bound    delivery-steps/data-postgres-0   standard       <unset>                          10s
~~~

- The migration `Completed`. Its log ends with `COMMIT`: the whole schema went in as one transaction.
- The API restarted twice, then became ready. `logs --previous` shows the last words of the container before the current one: it couldn't reach PostgreSQL during start-up. Nothing was wrong; the order sorted itself out through restarts. That's also why the API's restarts aren't a failure to fix here, but would be worth an alert if they never stopped.
- The claim `data-postgres-0` is `Bound` to a volume of 512 MiB that the `standard` StorageClass created for it. Its reclaim policy is `Delete`: if the claim is ever deleted, so is the data. Only deleting the *claim* does that; deleting Pods, or even the StatefulSet, doesn't.

### Step 5: A job that survives

Submit a job through the entry, and wait for the worker to complete it:

~~~bash
kubectl -n delivery-steps port-forward svc/frontend-entry 18080:8080 >/dev/null &
curl -s -H 'Content-Type: application/json' localhost:18080/jobs -d '{"description":"delivery","duration_ms":0}'
until curl -s localhost:18080/jobs/1 | grep -q completed; do sleep 1; done
curl -s localhost:18080/jobs/1
~~~

~~~text
$ kubectl -n delivery-steps port-forward svc/frontend-entry 18080:8080 >/dev/null &
$ curl -s -H 'Content-Type: application/json' localhost:18080/jobs -d '{"description":"delivery","duration_ms":0}'
{"id":1,"state":"queued","description":"delivery","duration_ms":0,"created_at":"2026-12-01T22:56:01.924536Z","updated_at":"2026-12-01T22:56:01.924536Z"}
$ curl -s localhost:18080/jobs/1
{"id":1,"state":"completed","description":"delivery","duration_ms":0,"created_at":"2026-12-01T22:56:01.924536Z","updated_at":"2026-12-01T22:56:07.613423Z"}
~~~

Queued, then completed about six seconds later. The worker had been retrying while the API restarted, with a growing pause between attempts, and picked the job up on its next try.

Now replace everything that holds the job, one after another: the worker, the API, and the database itself:

~~~bash
kubectl -n delivery-steps delete pod -l app=worker
kubectl -n delivery-steps delete pod -l app=jobs
kubectl -n delivery-steps rollout status deploy/jobs --timeout=120s
kubectl -n delivery-steps delete pod postgres-0
kubectl -n delivery-steps wait --for=condition=Ready pod/postgres-0 --timeout=120s
kubectl -n delivery-steps get pvc
curl -s localhost:18080/jobs/1
~~~

~~~text
$ kubectl -n delivery-steps delete pod -l app=worker
pod "worker-84b4fbcbf6-xz96v" deleted from delivery-steps namespace
$ kubectl -n delivery-steps delete pod -l app=jobs
pod "jobs-77476d4697-bkkjz" deleted from delivery-steps namespace
$ kubectl -n delivery-steps rollout status deploy/jobs --timeout=120s
Waiting for deployment "jobs" rollout to finish: 0 of 1 updated replicas are available...
deployment "jobs" successfully rolled out
$ kubectl -n delivery-steps delete pod postgres-0
pod "postgres-0" deleted from delivery-steps namespace
$ kubectl -n delivery-steps wait --for=condition=Ready pod/postgres-0 --timeout=120s
pod/postgres-0 condition met
$ kubectl -n delivery-steps get pvc
NAME              STATUS   VOLUME                                     CAPACITY   ACCESS MODES   STORAGECLASS   VOLUMEATTRIBUTESCLASS   AGE
data-postgres-0   Bound    pvc-0c69e31a-3aba-466d-b67c-b51d35a39930   512Mi      RWO            standard       <unset>                 29s
$ curl -s localhost:18080/jobs/1
{"id":1,"state":"completed","description":"delivery","duration_ms":0,"created_at":"2026-12-01T22:56:01.924536Z","updated_at":"2026-12-01T22:56:07.613423Z"}
~~~

Three new processes, and job 1 is still there, completed. The replacement `postgres-0` has the same name as the old one, so the StatefulSet gave it the same claim, `data-postgres-0`, bound to the same volume as before: the PostgreSQL process is new, the files are the ones it left. Compare lesson 01: same command, the opposite result.

## Break it

Take the database away completely, the way a mistaken scale-down or a lost node would, and ask the API for job 1:

~~~bash
kubectl -n delivery-steps scale statefulset postgres --replicas=0
kubectl -n delivery-steps wait --for=delete pod/postgres-0 --timeout=60s
kubectl -n delivery-steps get pods -l "app in (jobs,postgres)"
kubectl -n delivery-steps get pvc
curl -s -w "→ %{http_code}\n" localhost:18080/health
curl -s -w "→ %{http_code}\n" localhost:18080/jobs/1
~~~

Then bring it back:

~~~bash
kubectl -n delivery-steps scale statefulset postgres --replicas=1
kubectl -n delivery-steps wait --for=condition=Ready pod/postgres-0 --timeout=120s
curl -s -w "→ %{http_code}\n" localhost:18080/jobs/1
~~~

~~~text
$ kubectl -n delivery-steps scale statefulset postgres --replicas=0
statefulset.apps/postgres scaled
$ kubectl -n delivery-steps wait --for=delete pod/postgres-0 --timeout=60s
pod/postgres-0 condition met
$ kubectl -n delivery-steps get pods -l "app in (jobs,postgres)"
NAME                    READY   STATUS    RESTARTS   AGE
jobs-77476d4697-g5c64   1/1     Running   0          9s
$ kubectl -n delivery-steps get pvc
NAME              STATUS   VOLUME                                     CAPACITY   ACCESS MODES   STORAGECLASS   VOLUMEATTRIBUTESCLASS   AGE
data-postgres-0   Bound    pvc-0c69e31a-3aba-466d-b67c-b51d35a39930   512Mi      RWO            standard       <unset>                 33s
$ curl -s -w "→ %{http_code}\n" localhost:18080/health
{"status":"ok","service":"switchyard"}
→ 200
$ curl -s -w "→ %{http_code}\n" localhost:18080/jobs/1
{"error":"internal error"}
→ 500
$ kubectl -n delivery-steps scale statefulset postgres --replicas=1
statefulset.apps/postgres scaled
$ kubectl -n delivery-steps wait --for=condition=Ready pod/postgres-0 --timeout=120s
pod/postgres-0 condition met
$ curl -s -w "→ %{http_code}\n" localhost:18080/jobs/1
{"id":1,"state":"completed","description":"delivery","duration_ms":0,"created_at":"2026-12-01T22:56:01.924536Z","updated_at":"2026-12-01T22:56:07.613423Z"}
→ 200
~~~

Two things to notice:

- **The API stayed `1/1` ready, and `/health` said `200`, while every real request failed with `500`.** Its readiness probe checks only that it can answer, not that PostgreSQL is there. That was the right call in lesson 01 for *liveness* (restarting the API wouldn't bring the database back). For readiness it's a trade-off: if every API Pod reported unready when the database vanished, clients would get a quick `503` from the proxy instead of a `500`, but a short database blip would also take the whole API out of every Service at once. Either way, a green health check didn't mean the service worked; that's why lessons 05 and 08 judge releases by **client** results.
- **With no Pod at all, the claim stayed `Bound`,** and when PostgreSQL came back, job 1 came back with it. Scaling down doesn't touch claims. Data lives exactly as long as its claim.

Stop the port-forward with `kill %1`.

## Check it

1. You delete `postgres-0`. Why does the new Pod see the old data, when lesson 01's new API Pod saw nothing?
2. What actually deletes the database's data in this setup?
3. The API crashed twice at install time. Why is that acceptable here, and what would make it a problem?
4. Why does the migration run as a Job rather than at the start of the API?
5. Anyone who can read Secrets in the namespace can read the database password. What does a Secret protect against, then?
6. In the "Break it", the API was ready but failing. Name one argument for, and one against, making its readiness depend on the database.

<details>
<summary>Answers</summary>

1. The StatefulSet gives each Pod a fixed name, and the Pod named `postgres-0` always mounts the claim `data-postgres-0`. The data is on that claim's volume, not in the container. Lesson 01's API kept jobs in memory.
2. Deleting the claim `data-postgres-0`: its volume's reclaim policy is `Delete`. Deleting Pods, scaling to zero, or deleting the StatefulSet leaves the claim alone.
3. Kubernetes starts everything at once, so the API can start before PostgreSQL. Exiting and being restarted with back-off is a simple, reliable way to wait. It becomes a problem if it never stops: then something is really wrong (a bad password, a missing schema), and the restarts should alert someone.
4. The migration must run exactly once per release, not once per API Pod, and must finish before anything relies on the tables. A Job runs to completion once, can be waited on, and has its own log and retry limit. Several API replicas each migrating at start-up would race each other.
5. It keeps the password out of the chart, the image and version control, and lets access be granted by permission. It isn't encryption: protecting it from people who can read Secrets is a matter of who has that permission.
6. For: clients would get a fast, clear `503` instead of `500`s, and the proxy's counts would show the outage. Against: a brief database problem would take every API Pod out of its Service at once, turning a blip into a full outage of everything, including requests that didn't need the database.

</details>

This proves the jobs path keeps its state through the replacement of every process involved, with schema, credentials and start-up order handled by the cluster. It doesn't do the same for the **metadata** path, whose three Raft voters each need their own identity and their own log, and talk to each other directly. That's lesson 04.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| Pods `CreateContainerConfigError`, events say `secret "switchyard-db" not found` | Step 3 skipped, or run against another namespace | `bash ops/lab-secrets.sh delivery-steps "$PWD/.lab/step-secrets"` |
| `mkdir: cannot create directory '…/step-secrets': File exists` | The script already ran once | It's once per namespace. For a fresh namespace, delete the directory first |
| `secrets "switchyard-db" already exists` | Secrets left from an earlier run | `kubectl -n delivery-steps delete secret switchyard-db switchyard-gateway switchyard-peers`, then rerun |
| Job `migrate` fails, logs show an SQL error | Migrations not staged, or a broken migration in Core 03 | `bash ops/stage-db.sh`, then check the SQL in `jobs/db/` |
| `Job.batch "migrate" is invalid: … field is immutable` on upgrade | A completed Job's Pod template can't be changed | `kubectl -n delivery-steps delete job migrate`, then upgrade again |
| API `CrashLoopBackOff` for minutes | The database never became ready, or the password differs | `kubectl -n delivery-steps logs deploy/jobs --previous`; recreate Secrets *and* claim together if the password changed |
| A job stays `queued` | The worker is in retry back-off | Wait a few seconds; `kubectl -n delivery-steps logs deploy/worker` |

Read more: Kubernetes documentation, [StatefulSets](https://kubernetes.io/docs/concepts/workloads/controllers/statefulset/), especially "Stable Storage", and [Persistent Volumes](https://kubernetes.io/docs/concepts/storage/persistent-volumes/).
