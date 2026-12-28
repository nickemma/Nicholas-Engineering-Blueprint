# 00 Before you start

Somewhere in your system is a password that everybody knows about. It's in a setting, in a chat from last year, and on the laptop of somebody who has left. In this module you'll build a system without one: programs prove what they *are*, get a key that lives for seconds, and may do exactly what a policy says. Then you'll look for the ways around that policy, and deal with a key that got out anyway.

You need Go from [Go runtime and reliable services](../../../../2-core/01-go-runtime-and-reliable-services/README.md), and Docker. In [Tenancy](../../../shared-units/tenancy-and-abuse-control/README.md) you've signed tokens and used SPIRE. Here you'll build the inside of such a thing, so that it's no longer magic. Lessons 03 and 04 need `kind` and `kubectl` from [Kubernetes and delivery](../../../shared-units/kubernetes-and-delivery/README.md).

**[The rules](../../01-threat-modelling/lessons/00-before-you-start.md#the-rules) hold here, too.** You try out only your own lab, on your own machine.

## Set up the lab

~~~bash
mkdir ~/keys-lab && cd ~/keys-lab
git init -q
~~~

<!-- file: go.mod -->
~~~text
module keys

go 1.27
~~~

<!-- file: .gitignore -->
~~~text
bin/
run/
.lab.env
entries.json
~~~

<!-- file: db/schema.sql -->
~~~sql
CREATE TABLE jobs (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL, state text NOT NULL DEFAULT 'queued');
CREATE TABLE invoices (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, customer text NOT NULL, cents bigint NOT NULL);
INSERT INTO jobs (name) VALUES ('mail'), ('picture');
INSERT INTO invoices (customer, cents) VALUES ('ada', 4200);
-- What a workload may do. Nobody logs in as one of these.
CREATE ROLE can_work NOLOGIN;
GRANT SELECT, UPDATE ON jobs TO can_work;
CREATE ROLE can_bill NOLOGIN;
GRANT SELECT ON jobs TO can_bill;
GRANT SELECT, INSERT ON invoices TO can_bill;
-- The broker makes logins, and isn't a superuser. It can hand on these two roles, and use neither.
CREATE ROLE broker LOGIN CREATEROLE PASSWORD :'broker';
GRANT can_work, can_bill TO broker WITH ADMIN OPTION, INHERIT FALSE, SET FALSE;
GRANT pg_signal_backend TO broker;
~~~

Two roles say what a workload may do, and nobody can log in as one of them. The third is the only one with a password. Look at its rights: it can *hand on* the two roles, and use neither of them itself.

<!-- file: ops/lab.sh -->
~~~bash
#!/usr/bin/env bash
# lab.sh start|stop: a PostgreSQL for this lab. The address and the broker's password go into .lab.env, and nowhere else.
set -euo pipefail
cd "$(dirname "$0")/.."
docker rm -f -v keys-pg > /dev/null 2>&1 || true
[[ ${1:-start} = start ]] || exit 0
owner=$(openssl rand -hex 16) broker=$(openssl rand -hex 16)
docker run -d --name keys-pg -e POSTGRES_PASSWORD="$owner" -p 127.0.0.1::5432 postgres:17 > /dev/null
until docker exec keys-pg psql -h 127.0.0.1 -U postgres -c 'SELECT 1' > /dev/null 2>&1; do sleep 0.3; done
docker exec -i keys-pg psql -q -U postgres -v ON_ERROR_STOP=1 -v broker="$broker" < db/schema.sql
at=$(docker port keys-pg 5432/tcp)
(umask 077 && printf 'export BROKER_DB_URL="postgres://broker:%s@%s/postgres?sslmode=disable"\n' "$broker" "$at" > .lab.env)
echo "export DB_ADDRESS=\"postgres://$at/postgres?sslmode=disable\"" >> .lab.env
echo "PostgreSQL is at $at"
~~~

<!-- run: chmod +x ops/lab.sh && ops/lab.sh start -->

~~~bash
chmod +x ops/lab.sh
ops/lab.sh start
~~~

~~~text
$ chmod +x ops/lab.sh
$ ops/lab.sh start
PostgreSQL is at 127.0.0.1:32826
~~~

When you've finished for the day, `ops/lab.sh stop` takes the database away.

**How this guide works.** Type the code; don't paste it. A replay in the Blueprint's CI rebuilds every file from these pages and runs the same checks. Names of logins, process numbers and times will differ.

[Lesson 01](01-a-program-without-a-password.md) begins with a program that has no password.
