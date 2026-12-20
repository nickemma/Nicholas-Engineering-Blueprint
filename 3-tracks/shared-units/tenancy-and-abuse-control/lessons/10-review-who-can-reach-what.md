# 10 Review who can reach what

> Shared unit: Tenancy and abuse control · Time: ~5 h · Builds on: 09

## The problem

Every lesson so far added access: a token for a tenant, a role in PostgreSQL, a service account for the scaler, an entry in SPIRE, a Secret for a certificate. Each was needed when it was added. Nobody ever took one away.

That's how real systems drift. Permissions are added under deadline, for a feature, a migration, an incident, and they stay after the reason is gone. Each one left behind is something an attacker, or a bug, can use, and nobody is watching it because nobody remembers it.

An **access review** is the fix: list who and what can reach each resource, put evidence of use next to each grant, and remove what isn't needed. Done on a schedule, it's one of the most common security controls there is. This lesson writes one for the lab you've built, runs it, and acts on what it finds.

## The mental model

~~~text
       configuration: what is ALLOWED                    evidence: what HAPPENS
 SPIRE entries         who gets which identity     ⇄    the agent's log of SVIDs it issued
 service accounts      what each may ask the API   ⇄    which running Pods use each one
 Secrets               which credentials exist     ⇄    which Pods mount or read each one
 PostgreSQL roles      what each login may do      ⇄    who is connected; rows written per table
                                    │
                                    ▼
             allowed but never used → a candidate to remove
             used → check it's no more than the code needs
~~~

Two rules keep a review honest:

- **Configuration is the source of truth for what's allowed.** Don't infer permissions from behaviour. A login that has never deleted a row may still be allowed to.
- **Evidence of no use is not proof of no need.** A grant can sit idle for months and then be the one thing a rare path needs. Before you remove one, read the code that would use it.

## The pattern

**List every grant from configuration, put evidence of use beside it, read the code before cutting, cut, and check both that the service still works and that the cut grant is gone.**

## Build it

Work in `~/blueprint/delivery` with `KUBECONFIG` set, as in lesson 09.

### Step 1: The review script

Create `ops/access-review.py`:

<!-- file: ops/access-review.py -->
~~~python
"""List who and what can reach the lab's resources, next to evidence of use.

    python3 ops/access-review.py NAMESPACE

Reads configuration (SPIRE entries, service accounts and their RBAC, Secrets,
PostgreSQL roles and grants) and evidence (the SPIRE agent's log, running Pods,
PostgreSQL's connections and table statistics). It never prints a Secret's
contents and changes nothing.
"""

import json
import re
import subprocess
import sys
from collections import Counter


def run(*args, check=True):
    return subprocess.run(args, check=check, capture_output=True, text=True).stdout


def kube(namespace, *args):
    return json.loads(run("kubectl", "-n", namespace, *args, "-o", "json"))["items"]


def sql(namespace, query):
    out = run("kubectl", "-n", namespace, "exec", "postgres-0", "--", "psql", "-U", "switchyard",
              "-d", "switchyard", "-AtF", "|", "-c", query)
    return [line.split("|") for line in out.splitlines() if line]


def apps(pods):
    """The Pods, by their app label, as a short list: jobs,worker or metadata x3."""
    count = Counter(p["metadata"].get("labels", {}).get("app", p["metadata"]["name"]) for p in pods)
    return ",".join(a if n == 1 else f"{a} x{n}" for a, n in sorted(count.items())) or "-"


def table(header, rows):
    rows = [header] + [[str(c) for c in r] for r in rows]
    widths = [max(len(r[i]) for r in rows) for i in range(len(header))]
    for r in rows:
        print("  ".join(c.ljust(w) for c, w in zip(r, widths)).rstrip())
    print()


def identities(namespace, pods):
    print("== Identities SPIRE issues")
    entries = json.loads(run("kubectl", "-n", "spire", "exec", "spire-server-0", "--",
                             "/opt/spire/bin/spire-server", "entry", "show", "-output", "json"))["entries"]
    log = run("kubectl", "-n", "spire", "logs", "daemonset/spire-agent")
    fetched = Counter(re.findall(r'msg="Fetched X.509 SVID".*?spiffe_id="([^"]+)"', log))
    rows = []
    for e in sorted(entries, key=lambda e: e["spiffe_id"]["path"]):
        if e["parent_id"]["path"].startswith("/spire/server"):
            continue  # the node alias: who the agents are, not a workload
        sid = f"spiffe://{e['spiffe_id']['trust_domain']}{e['spiffe_id']['path']}"
        want = dict(s["value"].split(":", 1) for s in e["selectors"])
        matching = [p for p in pods
                    if want.get("ns", namespace) == namespace
                    and want.get("sa", p["spec"].get("serviceAccountName", "default"))
                    == p["spec"].get("serviceAccountName", "default")
                    and want.get("pod-name", p["metadata"]["name"]) == p["metadata"]["name"]
                    and ("container-name" not in want
                         or want["container-name"] in [c["name"] for c in p["spec"]["containers"]])]
        selectors = " ".join(s["value"] for s in e["selectors"])
        rows.append([sid, selectors, fetched[sid], apps(matching)])
    table(["ID", "SELECTORS", "FETCHED", "PODS NOW"], rows)


def service_accounts(namespace, pods):
    print(f"== Service accounts in {namespace}")

    def rules(sa):
        out = run("kubectl", "auth", "can-i", "--list", "-n", namespace,
                  f"--as=system:serviceaccount:{namespace}:{sa}")
        return set(out.splitlines()[1:])

    baseline = rules("access-review-baseline")  # one that doesn't exist: what every account gets
    rows = []
    for sa in kube(namespace, "get", "serviceaccounts"):
        name = sa["metadata"]["name"]
        extra = sorted(" ".join(r.split()) for r in rules(name) - baseline)
        using = [p for p in pods if p["spec"].get("serviceAccountName", "default") == name]
        pods_ok = run("kubectl", "auth", "can-i", "create", "pods", "-n", namespace,
                      f"--as=system:serviceaccount:{namespace}:{name}", check=False).strip()
        rows.append([name, apps(using), "; ".join(extra) or "-", pods_ok])
    table(["ACCOUNT", "PODS NOW", "BEYOND A NEW ACCOUNT", "CREATE PODS"], rows)


def secrets(namespace, pods):
    print(f"== Secrets in {namespace}")
    users = {}
    for p in pods:
        refs = [v["secret"]["secretName"] for v in p["spec"].get("volumes", []) if "secret" in v]
        for c in p["spec"].get("initContainers", []) + p["spec"]["containers"]:
            refs += [e["valueFrom"]["secretKeyRef"]["name"] for e in c.get("env", [])
                     if "secretKeyRef" in e.get("valueFrom", {})]
            refs += [e["secretRef"]["name"] for e in c.get("envFrom", []) if "secretRef" in e]
        for r in set(refs):
            users.setdefault(r, []).append(p)
    names = run("kubectl", "-n", namespace, "get", "secrets", "--no-headers",
                "-o", "custom-columns=NAME:.metadata.name,TYPE:.type").split("\n")
    rows = []
    for line in filter(None, names):
        name, kind = line.split()
        if kind == "helm.sh/release.v1":
            continue  # Helm's own record of each release
        rows.append([name, apps(users.get(name, [])) if name in users else "NOTHING"])
    table(["SECRET", "USED BY"], rows)


def database(namespace):
    print("== PostgreSQL logins")
    connected = Counter(u for (u,) in sql(namespace,
        "SELECT usename FROM pg_stat_activity WHERE datname = 'switchyard' AND pid <> pg_backend_pid()"))
    rows = [[r, s, b, connected[r]] for r, s, b in sql(namespace,
        "SELECT rolname, CASE WHEN rolsuper THEN 'yes' ELSE 'no' END, CASE WHEN rolbypassrls THEN 'yes' ELSE 'no' END "
        "FROM pg_roles WHERE rolcanlogin ORDER BY 1")]
    table(["LOGIN", "SUPERUSER", "BYPASSES RLS", "CONNECTIONS NOW"], rows)
    print("== Table privileges, and what has happened to each table")
    rows = sql(namespace, """
        SELECT g.table_name, g.grantee, string_agg(g.privilege_type, ',' ORDER BY g.privilege_type),
               s.n_tup_ins, s.n_tup_upd, s.n_tup_del
        FROM information_schema.role_table_grants g
        JOIN pg_stat_user_tables s ON s.relname = g.table_name
        WHERE g.table_schema = 'public'
        GROUP BY 1, 2, 4, 5, 6 ORDER BY 1, 2""")
    table(["TABLE", "GRANTEE", "PRIVILEGES", "INSERTED", "UPDATED", "DELETED"], rows)


def main():
    namespace = sys.argv[1]
    pods = kube(namespace, "get", "pods")
    running = [p for p in pods if p["status"]["phase"] == "Running"]
    identities(namespace, running)
    service_accounts(namespace, running)
    secrets(namespace, pods)  # a finished Job's Pod still used its Secrets
    database(namespace)


if __name__ == "__main__":
    main()
~~~

<!-- run: python3 -c 'import ast, sys; ast.parse(open(sys.argv[1]).read())' ops/access-review.py -->

Four sections, each a pair of "allowed" and "used":

- **Identities.** Every SPIRE entry, as JSON from the server, except the node alias, which names the agents rather than a workload. `FETCHED` counts the agent's `Fetched X.509 SVID` log lines for that ID: how often a workload really asked for it since the agent started. `PODS NOW` matches each entry's selectors against the running Pods.
- **Service accounts.** `kubectl auth can-i --list` with `--as` asks the API server what an account may do. Subtracting what a made-up account gets leaves only what was **granted** to this one. `CREATE PODS` asks the question lesson 09 ended on: an identity is only as safe as the right to create a Pod that claims it.
- **Secrets.** Names and types only, never contents. A Secret is "used" if some Pod mounts it or reads it into an environment variable. Count each Pod once per Secret, even if several environment variables come from that Secret. Finished Pods count too: the migration Job read the database password once.
- **PostgreSQL.** Logins with their two most dangerous attributes, who's connected now (`pg_stat_activity`), and every table grant next to that table's lifetime counts of inserted, updated and deleted rows (`pg_stat_user_tables`).

It changes nothing. The only thing it runs inside a container is `psql` with `SELECT` queries.

### Step 2: Run it

The capture below predates the recovery lab. After Kubernetes and delivery lesson 11, expect `backup-store` in the report as well. PostgreSQL uses it to archive WAL, the metadata voters' `log-copy` sidecars use it to upload their logs, and any retained `dump` Job Pods also reference it.

~~~text
$ python3 ops/access-review.py delivery-steps
== Identities SPIRE issues
ID                                        SELECTORS                                                                     FETCHED  PODS NOW
spiffe://switchyard.lab/client/reader     ns:delivery-steps sa:metadata-reader                                          3        -
spiffe://switchyard.lab/client/writer     ns:delivery-steps sa:metadata-writer                                          10       -
spiffe://switchyard.lab/metadata/gateway  container-name:gateway ns:delivery-steps sa:metadata                          30       metadata x3
spiffe://switchyard.lab/metadata/peer/1   container-name:peer-bridge ns:delivery-steps pod-name:metadata-0 sa:metadata  11       metadata
spiffe://switchyard.lab/metadata/peer/2   container-name:peer-bridge ns:delivery-steps pod-name:metadata-1 sa:metadata  11       metadata
spiffe://switchyard.lab/metadata/peer/3   container-name:peer-bridge ns:delivery-steps pod-name:metadata-2 sa:metadata  11       metadata

== Service accounts in delivery-steps
ACCOUNT          PODS NOW                                                                                             BEYOND A NEW ACCOUNT                             CREATE PODS
default          collector,frontend-canary,frontend-entry,frontend-stable x2,grafana,jobs,postgres,prometheus,worker  -                                                no
metadata         metadata x3                                                                                          -                                                no
metadata-reader  -                                                                                                    -                                                no
metadata-writer  -                                                                                                    -                                                no
worker-scaler    worker-scaler                                                                                        deployments.apps/scale [] [worker] [get update]  no

== Secrets in delivery-steps
SECRET              USED BY
switchyard-db       jobs,migrate,postgres
switchyard-gateway  NOTHING
switchyard-peers    NOTHING

== PostgreSQL logins
LOGIN       SUPERUSER  BYPASSES RLS  CONNECTIONS NOW
switchyard  yes        yes           2

== Table privileges, and what has happened to each table
TABLE              GRANTEE     PRIVILEGES                                               INSERTED  UPDATED  DELETED
job_effects        switchyard  DELETE,INSERT,REFERENCES,SELECT,TRIGGER,TRUNCATE,UPDATE  121       0        0
jobs               switchyard  DELETE,INSERT,REFERENCES,SELECT,TRIGGER,TRUNCATE,UPDATE  121       242      0
schema_migrations  switchyard  DELETE,INSERT,REFERENCES,SELECT,TRIGGER,TRUNCATE,UPDATE  5         0        0
submission_keys    switchyard  DELETE,INSERT,REFERENCES,SELECT,TRIGGER,TRUNCATE,UPDATE  0         0        0
~~~

Read it section by section.

**Identities.** Every entry is in use: the gateway and each voter's bridge fetch theirs continually (a new SVID every couple of minutes), and the reader and writer were fetched whenever you ran `meta-client.sh`. No Pod holds a client identity right now, which is right: clients only exist while they run. Nothing to remove.

**Service accounts.** Only `worker-scaler` has anything beyond the default, the one permission the Kubernetes unit's lesson 09 gave it: `get` and `update` on the `scale` of the Deployment named `worker`, and nothing else. It's running, and that unit's gate proved it uses it. No account may create Pods. So the only people who can become `client/writer` are those whose own credentials can create Pods here: you, as cluster admin. Nothing to remove.

**Secrets.** `switchyard-gateway` and `switchyard-peers` are used by **nothing**. Lesson 09 moved the metadata Pods to SVIDs, but these Secrets still hold the old private keys, all three voters' in one place, and the CA keys that signed them are in your `.lab` directory. The certificates have expired, so today they authenticate nothing. But the quickest "fix" for lesson 09's outage would have been to re-sign fresh certificates from those same CA keys, and then every problem lesson 09 removed would be back. A credential nothing needs can only carry risk.

Keep `backup-store` when the recovery workloads appear beside it. They still need it to write backups after the old certificate Secrets are removed.

**PostgreSQL.** This is the serious one. There is one login, `switchyard`, and it is a **superuser** that **bypasses row-level security**. It's the database's owner, the migration Job uses it, and so does the running API (the two connections). The API can drop tables, read any file the server process can, create roles, and delete or truncate every table. Look at the evidence beside it: in the lab's whole life, not one row has been deleted from any table.

### Step 3: Read the code before you cut

The evidence says nothing has been deleted. Does that mean the API never needs to delete? The table statistics count what happened, not what the code can do. Ask the code. Every statement the API runs is in `jobs/internal/pgstore` (`cmd/switchyard` only opens the pool), so list them, leaving out the tests:

~~~text
$ grep -rhoE --exclude='*_test.go' '(INSERT INTO|UPDATE|DELETE FROM|TRUNCATE) [a-z_]+|FROM [a-z_]+|nextval\(.[a-z_]+.\)' jobs/internal/pgstore | sort | uniq -c
      2 DELETE FROM submission_keys
      1 FROM changed
      2 FROM job_effects
      6 FROM jobs
      1 FROM submission_keys
      1 INSERT INTO job_effects
      1 INSERT INTO jobs
      1 INSERT INTO submission_keys
      3 UPDATE jobs
      2 nextval('switchyard_fence')
~~~

- The API reads `jobs`, `job_effects` and `submission_keys`; inserts into all three; updates only `jobs` (`FROM changed` is the name of a `WITH` clause in `store.go`, not a table).
- It **does** delete: from `submission_keys`, twice. Look in `submission.go`: an idempotency key that has expired is removed before a new one with the same name is stored, and a sweep removes all expired keys. The lab has simply never used an idempotency key, so the table's counters are all zero. Remove `DELETE` there and the first client to reuse an old key breaks.
- It takes `nextval('switchyard_fence')`, a **sequence**: the fencing tokens for worker leases from Core 03. The table statistics can't show that at all.
- It never deletes from `jobs` or `job_effects`, never truncates, never touches `schema_migrations`.

So the API needs: `SELECT, INSERT, UPDATE` on `jobs`; `SELECT, INSERT` on `job_effects`; `SELECT, INSERT, DELETE` on `submission_keys`; and the sequence. Nothing else, and certainly not superuser.

### Step 4: Remove the credentials nothing uses

~~~text
$ kubectl -n delivery-steps delete secret switchyard-gateway switchyard-peers
secret "switchyard-gateway" deleted from delivery-steps namespace
secret "switchyard-peers" deleted from delivery-steps namespace
~~~

Delete your local copies too. `lab-secrets.sh` wrote them under `.lab/step-secrets`, including both CAs' private keys:

~~~bash
rm -r .lab/step-secrets/gateway .lab/step-secrets/peers
~~~

If you ever switch the chart back to `metadata.identity=files`, `ops/lab-secrets.sh` makes fresh ones. The Kubernetes unit's live gate makes its own, in its own namespace, so it doesn't need these.

### Step 5: Give the API its own login

Keep `switchyard` as the owner, for migrations. Create a second login with exactly the list from step 3. Create `ops/app-login.sql`:

<!-- file: ops/app-login.sql -->
~~~sql
-- The jobs API's own login: exactly what internal/pgstore runs, nothing else.
--   kubectl -n NAMESPACE exec -i postgres-0 -- psql -U switchyard -d switchyard \
--     -v ON_ERROR_STOP=1 -v password=... < ops/app-login.sql
CREATE ROLE switchyard_app LOGIN PASSWORD :'password';
GRANT SELECT, INSERT, UPDATE ON jobs TO switchyard_app;
GRANT SELECT, INSERT ON job_effects TO switchyard_app;
GRANT SELECT, INSERT, DELETE ON submission_keys TO switchyard_app;
GRANT USAGE ON SEQUENCE switchyard_fence TO switchyard_app;
~~~

- `:'password'` is a `psql` variable, quoted as a string literal: the password comes from the command line, never from this file.
- No `DELETE` on `jobs` or `job_effects`, no `TRUNCATE` anywhere, nothing on `schema_migrations`, and the role isn't a superuser and doesn't bypass row-level security: a new role has none of those unless you give them.

Create the login, point the API's connection string at it, and restart the API:

~~~text
$ pw=$(openssl rand -hex 18)
$ kubectl -n delivery-steps exec -i postgres-0 -- psql -U switchyard -d switchyard -v ON_ERROR_STOP=1 -v password="$pw" < ops/app-login.sql
CREATE ROLE
GRANT
GRANT
GRANT
GRANT
$ kubectl -n delivery-steps patch secret switchyard-db --type merge -p "{\"stringData\":{\"url\":\"postgres://switchyard_app:$pw@postgres:5432/switchyard?sslmode=disable\"}}"
secret/switchyard-db patched
$ kubectl -n delivery-steps rollout restart deployment/jobs && kubectl -n delivery-steps rollout status deployment/jobs --timeout=90s
deployment.apps/jobs restarted
Waiting for deployment "jobs" rollout to finish: 0 out of 1 new replicas have been updated...
Waiting for deployment "jobs" rollout to finish: 0 out of 1 new replicas have been updated...
Waiting for deployment "jobs" rollout to finish: 0 out of 1 new replicas have been updated...
Waiting for deployment "jobs" rollout to finish: 0 of 1 updated replicas are available...
deployment "jobs" successfully rolled out
~~~

- The password exists only in your shell and in the Secret. `ON_ERROR_STOP=1` makes `psql` stop at the first failed statement instead of carrying on.
- The `switchyard-db` Secret has two keys. `password`, the owner's, is what PostgreSQL itself and the migration Job use, and it's unchanged. `url` is what the API reads, and now it names `switchyard_app`.
- The restart was needed: the API reads its connection string once, at startup.

Does everything still work? Submit a job through the entry, as a client would:

~~~text
$ kubectl -n delivery-steps port-forward svc/frontend-entry 18080:8080 >/dev/null 2>&1 & sleep 2
$ curl -s localhost:18080/jobs -H 'Content-Type: application/json' -d '{"description":"least privilege","duration_ms":0}'; echo
{"id":123,"state":"queued","description":"least privilege","duration_ms":0,"created_at":"2026-12-10T00:56:55.836804Z","updated_at":"2026-12-10T00:56:55.836804Z"}

$ sleep 3; curl -s localhost:18080/jobs/123; echo
{"id":123,"state":"completed","description":"least privilege","duration_ms":0,"created_at":"2026-12-10T00:56:55.836804Z","updated_at":"2026-12-10T00:56:55.844685Z"}

$ kill %1
~~~

Queued, then completed: the API inserted it, the worker leased it (an update and a fencing token), and the completion was recorded in `job_effects`. Your job ID will differ; use the one your `POST` returned.

And is the dangerous part gone? Don't find out by running `DELETE FROM jobs` on a live database. Ask PostgreSQL what the login **may** do:

~~~text
$ kubectl -n delivery-steps exec postgres-0 -- psql -U switchyard -d switchyard -c "SELECT t AS table_name, has_table_privilege('switchyard_app', t, 'DELETE') AS can_delete, has_table_privilege('switchyard_app', t, 'TRUNCATE') AS can_truncate FROM unnest(array['jobs', 'job_effects', 'submission_keys', 'schema_migrations']) AS t"
    table_name     | can_delete | can_truncate 
-------------------+------------+--------------
 jobs              | f          | f
 job_effects       | f          | f
 submission_keys   | t          | f
 schema_migrations | f          | f
(4 rows)
~~~

Only the one `DELETE` the code needs, and no `TRUNCATE` at all.

### Step 6: Run the review again

~~~text
$ python3 ops/access-review.py delivery-steps | sed -n "/Secrets in/,\$p"
== Secrets in delivery-steps
SECRET         USED BY
switchyard-db  jobs,migrate,postgres

== PostgreSQL logins
LOGIN           SUPERUSER  BYPASSES RLS  CONNECTIONS NOW
switchyard      yes        yes           0
switchyard_app  no         no            1

== Table privileges, and what has happened to each table
TABLE              GRANTEE         PRIVILEGES                                               INSERTED  UPDATED  DELETED
job_effects        switchyard      DELETE,INSERT,REFERENCES,SELECT,TRIGGER,TRUNCATE,UPDATE  123       0        0
job_effects        switchyard_app  INSERT,SELECT                                            123       0        0
jobs               switchyard      DELETE,INSERT,REFERENCES,SELECT,TRIGGER,TRUNCATE,UPDATE  123       246      0
jobs               switchyard_app  INSERT,SELECT,UPDATE                                     123       246      0
schema_migrations  switchyard      DELETE,INSERT,REFERENCES,SELECT,TRIGGER,TRUNCATE,UPDATE  5         0        0
submission_keys    switchyard      DELETE,INSERT,REFERENCES,SELECT,TRIGGER,TRUNCATE,UPDATE  0         0        0
submission_keys    switchyard_app  DELETE,INSERT,SELECT                                     0         0        0
~~~

- The two unused certificate Secrets are gone. In the recovery lab, `backup-store` still appears with the workloads that use it.
- `switchyard` still exists, as the owner, with no connections. `switchyard_app` has the API's connection and none of the dangerous attributes.
- Each of the app's grants is one that step 3 found in the code.

What's left as a superuser is used only by the migration Job, for a few seconds per release. A stricter setup would give migrations their own non-superuser owner too.

### Step 7: The cloud account

The same review applies to AWS, where it matters even more: IAM grants are easy to add, and the AWS unit's roles are the API's identity in the cloud. AWS keeps the evidence for you: for every role, the last time each service was used with it. That review is the last part of the AWS unit's [cloud exercise](../../aws-and-terraform/cloud-exercise.md#review-who-can-reach-what): you run it against your own account.

## Break it

Step 3 found the sequence only by reading the code. Suppose you had trusted the table statistics alone, and left it out. Take the grant away, then submit a job:

~~~text
$ kubectl -n delivery-steps exec postgres-0 -- psql -U switchyard -d switchyard -c 'REVOKE USAGE ON SEQUENCE switchyard_fence FROM switchyard_app'
REVOKE
$ kubectl -n delivery-steps port-forward svc/frontend-entry 18080:8080 >/dev/null 2>&1 & sleep 2
$ curl -s localhost:18080/jobs -H 'Content-Type: application/json' -d '{"description":"no fence","duration_ms":0}'; echo
{"id":124,"state":"queued","description":"no fence","duration_ms":0,"created_at":"2026-12-10T00:57:14.887301Z","updated_at":"2026-12-10T00:57:14.887301Z"}

$ sleep 5; curl -s localhost:18080/jobs/124; echo
{"id":124,"state":"queued","description":"no fence","duration_ms":0,"created_at":"2026-12-10T00:57:14.887301Z","updated_at":"2026-12-10T00:57:14.887301Z"}

$ kill %1
$ kubectl -n delivery-steps logs deployment/jobs --since=30s | grep -v '"route":"GET /' | tail -3
{"time":"2026-12-10T00:56:55.83968532Z","level":"INFO","msg":"request","method":"POST","route":"POST /jobs","status":201,"duration_ms":2}
{"time":"2026-12-10T00:57:14.890244004Z","level":"INFO","msg":"request","method":"POST","route":"POST /jobs","status":201,"duration_ms":3}
$ kubectl -n delivery-steps logs deployment/worker --since=2m | grep 'lease failed' | tail -1
{"time":"2026-12-10T00:57:28.795497055Z","level":"WARN","msg":"lease failed","error":"failed after 8 attempts: rpc error: code = Internal desc = internal error"}
$ kubectl -n delivery-steps logs postgres-0 --since=2m | grep 'permission denied' | tail -1
2026-12-10 00:57:31.147 UTC [11519] ERROR:  permission denied for sequence switchyard_fence
~~~

- The job was accepted (`201`, `queued`) and then never ran. Nothing failed for the client; the job just sat there.
- The worker's lease call failed with a bare `internal error`, retried eight times, and gave up, again and again.
- Only PostgreSQL's own log names the cause: `permission denied for sequence switchyard_fence`.

That's what a review that cuts too much looks like: no error at the front door, and a backlog that grows. Put it back, and the waiting job runs:

~~~text
$ kubectl -n delivery-steps exec postgres-0 -- psql -U switchyard -d switchyard -c 'GRANT USAGE ON SEQUENCE switchyard_fence TO switchyard_app'
GRANT
$ kubectl -n delivery-steps port-forward svc/frontend-entry 18080:8080 >/dev/null 2>&1 & sleep 5
$ curl -s localhost:18080/jobs/124; echo
{"id":124,"state":"completed","description":"no fence","duration_ms":0,"created_at":"2026-12-10T00:57:14.887301Z","updated_at":"2026-12-10T00:57:32.957055Z"}

$ kill %1
~~~

## Check it

1. Why does the review take permissions from configuration and not from the logs?
2. `submission_keys` had zero rows deleted, ever. Why does the app login still have `DELETE` on it?
3. Why are the old Secrets worth deleting when the certificates in them have already expired?
4. What does `CREATE PODS: no` for every account mean for the SPIFFE identities from lesson 09?
5. Why ask `has_table_privilege` instead of running the forbidden statement to see it fail?
6. A new migration adds a table the API must write to. What happens, and what has to change?

<details>
<summary>Answers</summary>

1. Configuration says what is **possible**, and that's what an attacker or a bug can use. Logs only show what has happened so far. A grant that has never been used is still a grant.
2. The code deletes expired idempotency keys, but the lab never used an idempotency key, so the counters never moved. Removing it would break the first client that reuses an old key. Evidence of no use isn't proof of no need: read the code.
3. Nothing uses them, so they can't help, only hurt. The CA keys could sign new certificates that the old configuration would trust, and one Secret still gathers every voter's key. Expiry protects only until someone renews, and renewing is the obvious move in an outage.
4. No workload in the namespace can create a Pod, so no workload can create one with `serviceAccountName: metadata-writer` and become the writer. Only humans (or systems) with Pod-creation rights there can, which here is the cluster admin.
5. It's read-only and gives the full answer for every table at once. Running `DELETE FROM jobs` to prove it fails risks deleting every job if you were wrong, on exactly the system you were trying to make safer.
6. The API gets `permission denied for table …` until the new table is granted to `switchyard_app`. The migration that creates a table should grant what the app needs on it (or the owner sets `ALTER DEFAULT PRIVILEGES` once), and the review checks it next time.

</details>

This proves the review finds real, unneeded access and that removing it keeps the service working: two Secrets holding old private keys, deleted; the API moved from a superuser to a login with only the privileges its code uses, with a job run end to end and the removed privileges confirmed gone. It doesn't prove the review is complete: anything this script doesn't list (your own kubeconfig, the cluster's other namespaces, the registry) it can't review. A real review starts from an inventory of every resource, not from what one script knows how to ask.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `CalledProcessError` on `spire-server entry show` | SPIRE isn't running, or lesson 09 wasn't done | `kubectl -n spire get pods` |
| `FETCHED` is 0 for every ID | The agent restarted since the workloads fetched, or doesn't log at `DEBUG` | The count starts at the agent's start; run `meta-client.sh` once and look again |
| `NOTICE: empty string is not a valid password` and the API never becomes ready | `pw` was empty in the shell that ran `psql` (a new terminal, or a typo) | `DROP ROLE switchyard_app;` as `switchyard`, then step 5 again in one shell |
| `password authentication failed for user "switchyard_app"` in the API's log | The URL's password differs from the role's | Run step 5's `patch` again with the same `$pw`, then restart `jobs` |
| Jobs stay `queued`, the worker logs `lease failed … internal error` | The app login lacks the sequence (Break it) | `GRANT USAGE ON SEQUENCE switchyard_fence TO switchyard_app` |
| `permission denied for table …` after a new migration | The new table was never granted to the app login | Grant it in the migration |

Read more: PostgreSQL documentation, [Privileges](https://www.postgresql.org/docs/17/ddl-priv.html), and the Kubernetes documentation's [RBAC good practices](https://kubernetes.io/docs/concepts/security/rbac-good-practices/), especially "Workload creation".
