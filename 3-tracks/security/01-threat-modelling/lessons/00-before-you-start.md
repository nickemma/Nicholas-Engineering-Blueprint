# 00 Before you start

You've built a service that checks who's asking, keeps customers apart, and limits how much each of them may use. Is it secure? "I think so" isn't an answer, and neither is a long list of tools. This module teaches the first thing that a security engineer does: find out what can go wrong, decide what to do about it, and keep that decision true while the code changes.

You need [Tenancy and abuse control](../../../shared-units/tenancy-and-abuse-control/README.md), at least lessons 00 to 08. You'll attack and repair the service that you built there.

## The rules

This track shows you real attacks. They work, and that's the point. So these rules come before everything else:

- **Attack only what's yours.** Everything in this track runs on your own machine, on `127.0.0.1` or in a container or virtual machine without a network. The attack scripts refuse any other address. Leave that check in.
- **Permission is written down.** If you ever test somebody else's system, you have a document that says which system, which methods, from when to when, and whom to call. A friend who says "sure, try it" isn't a document. In most countries, trying without permission is a crime, even if you break nothing and mean well.
- **Every attack ends in a repair and a test.** Breaking something is half of the work. Nobody pays for that half alone.
- **If you find a real hole somewhere, tell the owner privately,** and give them time. Look for a file called `security.txt` or `SECURITY.md` first.

## Set up the lab

Make a copy, so that your finished unit stays as it is:

<!-- continue: ../../../shared-units/tenancy-and-abuse-control into tenancy -->
<!-- run: cp -r tenancy/cmd tenancy/db tenancy/internal tenancy/go.mod tenancy/go.sum . && rm -r tenancy -->

~~~bash
export blueprint=$(pwd)      # in your clone of the Blueprint
mkdir ~/security-lab && cd ~/security-lab
cp -r ~/blueprint/tenancy/{cmd,db,internal,go.mod,go.sum} .   # wherever your unit's directory is
git init -q
~~~

The passwords of the lab must never get into Git:

<!-- file: .gitignore -->
~~~text
.lab.env
clients.json
bin/
~~~

And one script starts PostgreSQL and Redis, and makes new passwords each time:

<!-- file: ops/lab.sh -->
~~~bash
#!/usr/bin/env bash
# lab.sh start | stop: PostgreSQL and Redis for the lab, reachable from this machine only.
# The passwords go into .lab.env, which only you can read. Run: . ./.lab.env
set -euo pipefail
cd "$(dirname "$0")/.."
docker rm -f -v security-pg security-redis > /dev/null 2>&1 || true
[[ ${1:-} = start ]] || { rm -f .lab.env clients.json; exit 0; }
umask 077
secret() { python3 -c 'import secrets; print(secrets.token_hex(24))'; }
admin=$(secret) api=$(secret)
docker run -d --name security-pg -e POSTGRES_PASSWORD="$admin" -e POSTGRES_DB=tenancy -p 127.0.0.1::5432 postgres:17 > /dev/null
docker run -d --name security-redis -p 127.0.0.1::6379 redis:8 > /dev/null
for _ in $(seq 60); do
    docker exec security-pg psql -h 127.0.0.1 -U postgres -d tenancy -c 'SELECT 1' > /dev/null 2>&1 && break
    sleep 0.5
done
{
    echo "CREATE ROLE tenant_api LOGIN PASSWORD '$api';"
    cat db/schema.sql
    echo "INSERT INTO tenant_lab.jobs (tenant, id, name) VALUES ('acme', 'shared', 'Acme fixture'), ('blue', 'shared', 'Blue fixture'), ('blue', 'blue-only', 'Blue only');"
} | docker exec -i security-pg psql -X -q -v ON_ERROR_STOP=1 -U postgres -d tenancy
python3 - > clients.json <<'PY'
import json, secrets
clients = {"acme-write": ("acme", "writer"), "acme-view": ("acme", "reader"), "blue-view": ("blue", "reader")}
print(json.dumps({name: {"tenant": t, "role": r, "secret": secrets.token_hex(24)} for name, (t, r) in clients.items()}, indent=1))
PY
cat > .lab.env <<ENV
export TENANT_DB_URL="postgres://tenant_api:$api@$(docker port security-pg 5432/tcp)/tenancy?sslmode=disable"
export TENANT_REDIS_URL="redis://$(docker port security-redis 6379/tcp)/0"
export TENANT_QUOTA_MODE=redis TENANT_CREDENTIALS_FILE="$PWD/clients.json" TENANT_LAB_ADDR=127.0.0.1:8099 TENANT_TEST_LIVE=1
ENV
echo "the lab is ready: . ./.lab.env"
~~~

<!-- run: set -o pipefail && chmod +x ops/lab.sh && ops/lab.sh start && . ./.lab.env && go test -count=1 ./... 2>&1 | grep -v 'no test files' && ls -l .lab.env clients.json | cut -c1-10 -->

~~~bash
chmod +x ops/lab.sh
ops/lab.sh start
. ./.lab.env
go test -count=1 ./... 2>&1 | grep -v 'no test files'
ls -l .lab.env clients.json | cut -c1-10
~~~

~~~text
$ chmod +x ops/lab.sh
$ ops/lab.sh start
the lab is ready: . ./.lab.env
$ . ./.lab.env
$ go test -count=1 ./... 2>&1 | grep -v 'no test files'
ok  	switchyard/tenantlab/internal/api	0.489s
ok  	switchyard/tenantlab/internal/identity	0.028s
ok  	switchyard/tenantlab/internal/quota	0.018s
$ ls -l .lab.env clients.json | cut -c1-10
-rw-------
-rw-------
~~~

`TENANT_TEST_LIVE` is set now, so the unit's live test runs, too. When you come back tomorrow, run `ops/lab.sh start` again, and then `. ./.lab.env` in each terminal. `ops/lab.sh stop` removes everything.

**How this guide works.** Type the code; don't paste it. A replay in the Blueprint's CI rebuilds every file from these pages and runs the same checks. Counts should match ours, times won't.

[Lesson 01](01-draw-what-you-have.md) starts with a question that sounds easy: what do you have?
