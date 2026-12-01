# 04 Scope PostgreSQL to the tenant

> Shared unit: Tenancy and abuse control · Time: ~5 h · Builds on: 03

## The problem

Acme and Blue both have a job called `shared`. That's normal: tenants choose their own IDs, and they'll often choose the same ones. So the jobs table can't be keyed by job ID alone. It has to be keyed by tenant *and* ID, and every query has to say which tenant:

~~~sql
SELECT id, name FROM tenant_lab.jobs WHERE tenant = $1 AND id = $2
~~~

Now picture the codebase a year later, with forty queries. Someone adds a report, a search, an export, and one of them forgets `tenant = $1`. Code review misses it, because the query looks fine and the tests use one tenant. That one query now returns every tenant's rows. This is the most common way multi-tenant systems leak data, and it's a plain bug, not an attack.

The token from lessons 01–03 tells you the tenant. This lesson makes **PostgreSQL itself** refuse to show or accept another tenant's rows, so a forgotten filter returns nothing instead of everything.

## The mental model

~~~text
request for tenant acme
  │
  ├─ take a connection from the pool
  ├─ BEGIN
  ├─ set switchyard.tenant = 'acme'  FOR THIS TRANSACTION ONLY
  ├─ SELECT / INSERT ── row policy: only rows where tenant = 'acme'
  ├─ COMMIT ── the setting disappears with the transaction
  └─ connection goes back to the pool, carrying no tenant
~~~

PostgreSQL **row-level security** (RLS) attaches a policy to a table: a condition every row must meet to be seen (`USING`) or written (`WITH CHECK`) by a given role. PostgreSQL adds it to every query that role runs, including the forgotten one.

The policy needs to know the current tenant. A **custom setting** carries it: PostgreSQL lets you set your own named variables, like `switchyard.tenant`, and read them in SQL with `current_setting`. Set with `is_local = true`, the value lasts only until the end of the transaction.

That last detail is the important one. Servers don't open a new database connection per request; they reuse a pool of them. A setting that outlived its transaction would ride along to whichever request uses that connection next, which might be Blue's.

## The pattern

**Run the application as a role the database restricts, and give each transaction exactly one tenant.**

- The **owner** role creates the table and the policy. The **runtime** role, the one the API logs in as, can only use the table, with the operations it needs, and can't change the rules.
- `FORCE ROW LEVEL SECURITY`, so the policy applies even to the table's owner.
- Set the tenant **inside** the transaction with `set_config(…, true)`, from the verified token, as a query parameter.
- With no tenant set, the policy matches **nothing**.
- Keep `WHERE tenant = $1` in the application too. The policy is the safety net, not a reason to drop the filter.

## Build it

### Step 1: Start a lab PostgreSQL

This container stays running until lesson 08:

~~~bash
docker run -d --name tenant-pg -p 127.0.0.1::5432 \
  -e POSTGRES_PASSWORD="$(python3 -c 'import secrets; print(secrets.token_hex(24))')" \
  -e POSTGRES_DB=tenancy postgres:17
until docker exec tenant-pg pg_isready -h 127.0.0.1 -d tenancy; do sleep 1; done
~~~

~~~text
55733ee6e9e7972e27bcd8fa66261dfdee4023c9c91f59f23b8a39a610bffc71
127.0.0.1:5432 - no response
127.0.0.1:5432 - no response
127.0.0.1:5432 - accepting connections
~~~

- The long hex string is the new container's ID; yours will differ.
- `-p 127.0.0.1::5432` publishes PostgreSQL on a free port, on loopback only, so nothing outside your machine can reach it. Lesson 07 looks the port up.
- The superuser `postgres` gets a random password nobody writes down. You won't need it: the next step talks to PostgreSQL from *inside* the container, where the image trusts local connections.
- You may see `no response` a few times before `accepting connections`.

### Step 2: Two ways in

Define two shell helpers, one per role:

~~~bash
owner()   { docker exec -i tenant-pg sh -c 'psql -X -a -U postgres -d tenancy 2>&1'; }
runtime() { docker exec -i tenant-pg sh -c 'psql -X -a -U tenant_api -d tenancy 2>&1'; }
~~~

Each runs `psql` inside the container and reads SQL from its standard input, so you can feed it a block of statements. `-X` ignores any personal `psql` settings, `-a` echoes each statement before its result, and `2>&1` *inside* the container keeps error messages next to the statement that caused them. (Done outside, Docker carries errors and normal output separately, and they can arrive out of order.)

### Step 3: Create the runtime role

~~~bash
owner <<'SQL'
CREATE ROLE tenant_api LOGIN NOSUPERUSER NOBYPASSRLS;
SQL
~~~

~~~text
CREATE ROLE tenant_api LOGIN NOSUPERUSER NOBYPASSRLS;
CREATE ROLE
~~~

`tenant_api` is what the API will log in as. `NOSUPERUSER` and `NOBYPASSRLS` are the defaults, but writing them down makes the intent clear, and the live test in lesson 08 checks them: a superuser, or any role with `BYPASSRLS`, ignores every row policy. It has no password yet; lesson 07 sets one, when the API connects over the network.

### Step 4: The table and its policy

Create `db/schema.sql`:

<!-- file: db/schema.sql -->
~~~sql
CREATE SCHEMA tenant_lab;
CREATE TABLE tenant_lab.jobs (
    tenant text NOT NULL,
    id text NOT NULL,
    name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
    PRIMARY KEY (tenant, id)
);

ALTER TABLE tenant_lab.jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_lab.jobs FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON tenant_lab.jobs TO tenant_api
    USING (tenant = nullif(current_setting('switchyard.tenant', true), ''))
    WITH CHECK (tenant = nullif(current_setting('switchyard.tenant', true), ''));

GRANT USAGE ON SCHEMA tenant_lab TO tenant_api;
GRANT SELECT, INSERT ON tenant_lab.jobs TO tenant_api;
~~~

Line by line:

- `PRIMARY KEY (tenant, id)`: the key is the **pair**, so `acme/shared` and `blue/shared` are different rows, and an ID is only unique within its tenant.
- `CHECK (length(name) BETWEEN 1 AND 100)`: the database refuses an empty or huge name, whatever the API does.
- `ENABLE ROW LEVEL SECURITY` turns policies on for this table. With RLS enabled and **no** policy, a restricted role sees no rows at all: the default is deny.
- `FORCE ROW LEVEL SECURITY` applies the policies to the table's **owner** too. Without it, the owner bypasses them. Here the API doesn't own the table, but if someone later "simplifies" deployment by running the API as the owner, `FORCE` keeps the policy on.
- `CREATE POLICY tenant_isolation … TO tenant_api` applies to the runtime role:
  - `USING (…)` decides which existing rows it can see (for `SELECT`, and for `UPDATE`/`DELETE` if it had them). Rows that fail are silently left out, as if they didn't exist.
  - `WITH CHECK (…)` decides which rows it may **write**. A row that fails is refused with an error.
  - `current_setting('switchyard.tenant', true)` reads the setting; the `true` means "return NULL rather than fail if it was never set".
  - `nullif(…, '')` turns an empty string into NULL. You'll see in step 6 why an empty string appears. `tenant = NULL` is never true in SQL, so with no tenant, nothing matches.
- `GRANT USAGE ON SCHEMA` lets the role refer to objects in the schema. `GRANT SELECT, INSERT` gives it exactly the two operations the API has: read a job, create a job. No `UPDATE`, no `DELETE`, no `TRUNCATE`.

Apply it as the owner:

~~~bash
docker exec -i tenant-pg psql -X -q -v ON_ERROR_STOP=1 -U postgres -d tenancy < db/schema.sql
~~~

No output means every statement succeeded: `-q` hides the confirmations, and `ON_ERROR_STOP=1` would stop at the first error and exit non-zero.

<details>
<summary>Hint: <code>ERROR: role "tenant_api" does not exist</code></summary>

The policy and grants name the runtime role, so it must exist first. Run step 3, then apply the schema again. If the schema had partly applied, start over with a fresh container: `docker rm -fv tenant-pg` and step 1.

</details>

### Step 5: Add fixtures as the owner

~~~bash
owner <<'SQL'
INSERT INTO tenant_lab.jobs (tenant, id, name) VALUES
  ('acme', 'shared', 'Acme fixture'),
  ('blue', 'shared', 'Blue fixture'),
  ('blue', 'blue-only', 'Blue private fixture');
SELECT * FROM tenant_lab.jobs ORDER BY tenant, id;
SQL
~~~

~~~text
INSERT INTO tenant_lab.jobs (tenant, id, name) VALUES
  ('acme', 'shared', 'Acme fixture'),
  ('blue', 'shared', 'Blue fixture'),
  ('blue', 'blue-only', 'Blue private fixture');
INSERT 0 3
SELECT * FROM tenant_lab.jobs ORDER BY tenant, id;
 tenant |    id     |         name
--------+-----------+----------------------
 acme   | shared    | Acme fixture
 blue   | blue-only | Blue private fixture
 blue   | shared    | Blue fixture
(3 rows)
~~~

Two tenants, the same ID twice, and one job only Blue has. The owner sees all three rows. Step 8 explains why.

### Step 6: Read as the runtime role

~~~bash
runtime <<'SQL'
SELECT quote_nullable(current_setting('switchyard.tenant', true)) AS tenant, count(*) FROM tenant_lab.jobs;
BEGIN;
SELECT set_config('switchyard.tenant', 'acme', true);
SELECT * FROM tenant_lab.jobs;
COMMIT;
SELECT quote_nullable(current_setting('switchyard.tenant', true)) AS tenant, count(*) FROM tenant_lab.jobs;
BEGIN;
SELECT set_config('switchyard.tenant', 'blue', true);
SELECT * FROM tenant_lab.jobs ORDER BY id;
COMMIT;
SQL
~~~

`quote_nullable` shows a value in quotes, or `NULL`, so you can tell an empty string from nothing.

~~~text
SELECT quote_nullable(current_setting('switchyard.tenant', true)) AS tenant, count(*) FROM tenant_lab.jobs;
 tenant | count
--------+-------
 NULL   |     0
(1 row)

BEGIN;
BEGIN
SELECT set_config('switchyard.tenant', 'acme', true);
 set_config
------------
 acme
(1 row)

SELECT * FROM tenant_lab.jobs;
 tenant |   id   |     name
--------+--------+--------------
 acme   | shared | Acme fixture
(1 row)

COMMIT;
COMMIT
SELECT quote_nullable(current_setting('switchyard.tenant', true)) AS tenant, count(*) FROM tenant_lab.jobs;
 tenant | count
--------+-------
 ''     |     0
(1 row)

BEGIN;
BEGIN
SELECT set_config('switchyard.tenant', 'blue', true);
 set_config
------------
 blue
(1 row)

SELECT * FROM tenant_lab.jobs ORDER BY id;
 tenant |    id     |         name
--------+-----------+----------------------
 blue   | blue-only | Blue private fixture
 blue   | shared    | Blue fixture
(2 rows)

COMMIT;
COMMIT
~~~

Read it in order:

1. No tenant set: the setting is `NULL`, and `count(*)` is **0**. Not an error: the rows are simply invisible. A query with a forgotten filter, run without a tenant, returns nothing.
2. Inside a transaction with tenant `acme`: `SELECT *`, **no `WHERE` at all**, returns only Acme's row. That's the forgotten-filter query, made safe.
3. After `COMMIT`, the setting is `''`: an **empty string**, not `NULL`. Once a custom setting has been used in a session, PostgreSQL remembers it exists and resets it to empty at the end of the transaction. That's why the policy has `nullif(…, '')`: without it, the comparison would be `tenant = ''`, which happens to match nothing too, but only because no tenant is called `''`. With `nullif`, "no tenant" means NULL, and NULL matches nothing by definition.
4. Tenant `blue`: both of Blue's rows, `blue-only` and `shared`, and never Acme's `shared`.

### Step 7: Write as the runtime role

~~~bash
runtime <<'SQL'
BEGIN;
SELECT set_config('switchyard.tenant', 'acme', true);
INSERT INTO tenant_lab.jobs (tenant, id, name) VALUES ('blue', 'planted', 'written for blue by acme');
ROLLBACK;
INSERT INTO tenant_lab.jobs (tenant, id, name) VALUES ('acme', 'unscoped', 'no tenant context');
UPDATE tenant_lab.jobs SET name = 'renamed' WHERE id = 'shared';
BEGIN;
SELECT set_config('switchyard.tenant', 'acme', true);
INSERT INTO tenant_lab.jobs (tenant, id, name) VALUES ('acme', 'shared', 'again');
ROLLBACK;
SQL
~~~

~~~text
BEGIN;
BEGIN
SELECT set_config('switchyard.tenant', 'acme', true);
 set_config
------------
 acme
(1 row)

INSERT INTO tenant_lab.jobs (tenant, id, name) VALUES ('blue', 'planted', 'written for blue by acme');
ERROR:  new row violates row-level security policy for table "jobs"
ROLLBACK;
ROLLBACK
INSERT INTO tenant_lab.jobs (tenant, id, name) VALUES ('acme', 'unscoped', 'no tenant context');
ERROR:  new row violates row-level security policy for table "jobs"
UPDATE tenant_lab.jobs SET name = 'renamed' WHERE id = 'shared';
ERROR:  permission denied for table jobs
BEGIN;
BEGIN
SELECT set_config('switchyard.tenant', 'acme', true);
 set_config
------------
 acme
(1 row)

INSERT INTO tenant_lab.jobs (tenant, id, name) VALUES ('acme', 'shared', 'again');
ERROR:  duplicate key value violates unique constraint "jobs_pkey"
ROLLBACK;
ROLLBACK
~~~

Four refusals, each from a different layer:

| Statement | Refused by |
|---|---|
| Acme's transaction writes a row for Blue | `WITH CHECK`: `new row violates row-level security policy` |
| An insert with no tenant set | `WITH CHECK` again: NULL matches nothing |
| `UPDATE` | The grants: `permission denied`. The role was never given `UPDATE` |
| A second `acme/shared` | The composite primary key: duplicate within a tenant |

The first one matters most. Without `WITH CHECK`, a bug that wrote the wrong tenant column would plant a row in another tenant's data, invisible to the writer and visible to the victim.

### Step 8: Who bypasses the policy

~~~bash
owner <<'SQL'
SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname IN ('postgres', 'tenant_api') ORDER BY rolname;
SELECT current_user, count(*) FROM tenant_lab.jobs;
SQL
~~~

~~~text
SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname IN ('postgres', 'tenant_api') ORDER BY rolname;
  rolname   | rolsuper | rolbypassrls
------------+----------+--------------
 postgres   | t        | t
 tenant_api | f        | f
(2 rows)

SELECT current_user, count(*) FROM tenant_lab.jobs;
 current_user | count
--------------+-------
 postgres     |     3
(1 row)
~~~

`postgres` is a superuser, and superusers (and any role with `BYPASSRLS`) skip row policies entirely; `FORCE` doesn't change that. That's why step 5 saw three rows. It's also why the API must never connect as `postgres`, however convenient: every policy in this lesson would silently stop applying, and every test would still pass, because the rows they expect would still be there, along with everyone else's.

### Step 9: The store

The API reaches the table through a small store. Create `internal/jobs/store.go`:

<!-- file: internal/jobs/store.go -->
~~~go
package jobs

import (
	"context"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type Job struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type Store struct{ Pool *pgxpool.Pool }

func (s Store) begin(ctx context.Context, tenant string) (pgx.Tx, error) {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	if _, err := tx.Exec(ctx, "SELECT set_config('switchyard.tenant', $1, true)", tenant); err != nil {
		_ = tx.Rollback(ctx)
		return nil, err
	}
	return tx, nil
}

func (s Store) Get(ctx context.Context, tenant, id string) (Job, error) {
	tx, err := s.begin(ctx, tenant)
	if err != nil {
		return Job{}, err
	}
	defer tx.Rollback(ctx)

	// Keep both the lookup and the database policy explicitly scoped.
	var result Job
	err = tx.QueryRow(ctx, "SELECT id, name FROM tenant_lab.jobs WHERE tenant = $1 AND id = $2",
		tenant, id).Scan(&result.ID, &result.Name)
	if err != nil {
		return Job{}, err
	}
	return result, tx.Commit(ctx)
}

func (s Store) Create(ctx context.Context, tenant string, job Job) error {
	tx, err := s.begin(ctx, tenant)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, "INSERT INTO tenant_lab.jobs (tenant, id, name) VALUES ($1, $2, $3)",
		tenant, job.ID, job.Name); err != nil {
		return err
	}
	return tx.Commit(ctx)
}
~~~

- `Store` wraps a `pgxpool.Pool`: a pool of connections, reused between requests. That reuse is why the tenant must be transaction-local.
- `begin` starts a transaction and immediately runs `set_config('switchyard.tenant', $1, true)`. The tenant is a **parameter** (`$1`), never pasted into the SQL text, so a tenant name can't change the statement. The `true` makes it last only for this transaction. If setting it fails, the transaction is rolled back and nothing runs without a tenant.
- `Get` runs inside that transaction and **still** filters by `tenant = $1`: the application filter and the policy, both. `pgx.ErrNoRows` comes back when the row doesn't exist **or** belongs to another tenant; the store can't tell the difference, and neither can the caller. Lesson 05 turns both into the same `404`.
- `defer tx.Rollback(ctx)` runs on every return. After a successful `Commit`, a rollback does nothing, so the defer only matters on the error paths, where it makes sure no transaction is left open on a pooled connection.
- `Create` is the same shape, with an `INSERT`. A duplicate surfaces as PostgreSQL error `23505`, which lesson 05 maps to `409 Conflict`.

~~~bash
go vet ./... && go build ./...
~~~

<!-- run: go vet ./... && go build ./... -->

The store runs against the database for real in lesson 07, through the API.

## Break it

Make the setting **session**-level instead of transaction-level, the way a reasonable-looking bug would: `false` instead of `true`. As the runtime role:

~~~bash
runtime <<'SQL'
SELECT set_config('switchyard.tenant', 'acme', false);
SELECT tenant, id FROM tenant_lab.jobs;
BEGIN;
SELECT set_config('switchyard.tenant', 'blue', true);
SELECT tenant, id FROM tenant_lab.jobs ORDER BY id;
COMMIT;
SELECT quote_nullable(current_setting('switchyard.tenant', true)) AS tenant, id FROM tenant_lab.jobs;
SQL
~~~

~~~text
SELECT set_config('switchyard.tenant', 'acme', false);
 set_config
------------
 acme
(1 row)

SELECT tenant, id FROM tenant_lab.jobs;
 tenant |   id
--------+--------
 acme   | shared
(1 row)

BEGIN;
BEGIN
SELECT set_config('switchyard.tenant', 'blue', true);
 set_config
------------
 blue
(1 row)

SELECT tenant, id FROM tenant_lab.jobs ORDER BY id;
 tenant |    id
--------+-----------
 blue   | blue-only
 blue   | shared
(2 rows)

COMMIT;
COMMIT
SELECT quote_nullable(current_setting('switchyard.tenant', true)) AS tenant, id FROM tenant_lab.jobs;
 tenant |   id
--------+--------
 'acme' | shared
(1 row)
~~~

Think of the three queries as three requests sharing one pooled connection. The first request (Acme) set its tenant for the whole session. The second (Blue) set its own, locally, and was fine. But the third request set **nothing**, and it still sees Acme's row: when Blue's transaction ended, the setting went back to the *session* value, `'acme'`. In the API, that's a request whose tenant failed to apply, reading as whichever tenant last used the connection.

Lesson 08's live test catches exactly this in `store.go`, by reusing one connection and checking that an unscoped transaction sees zero rows.

## Check it

1. A new query forgets `WHERE tenant = $1`. What does it return for the runtime role, with and without a tenant set?
2. What's the difference between what `USING` and `WITH CHECK` protect?
3. Why is the tenant set with `is_local = true`, and what would `false` cause with a connection pool?
4. Why does the policy wrap `current_setting` in `nullif(…, '')`?
5. Why must the API never connect as `postgres`, even in a lab?
6. A reader asks for `blue-only` while scoped to Acme. What does PostgreSQL return, and why does that matter for the API's response?

<details>
<summary>Answers</summary>

1. With a tenant set: only that tenant's rows. Without one: no rows. Either way, never another tenant's.
2. `USING` filters the rows a role can *see*; others silently don't exist for it. `WITH CHECK` validates rows a role *writes*; a row that fails is refused with an error.
3. So the setting ends with the transaction, and the connection returns to the pool carrying no tenant. With `false`, it would stay on the connection, and a later transaction that set nothing would run as the previous request's tenant.
4. After a transaction-local setting ends, the setting reads as `''`, not NULL. `nullif` turns that back into NULL, which matches no row by definition, rather than relying on no tenant being named `''`.
5. Superusers bypass row-level security. Every policy would silently stop applying, and tests that only check "my rows are there" would still pass.
6. No row, exactly as for a job that doesn't exist. So the API can't accidentally reveal that Blue has a job with that ID: lesson 05 answers `404` for both.

</details>

This proves the database itself confines the runtime role to one tenant per transaction, refuses cross-tenant writes and operations it wasn't granted, and shows nothing without a tenant. It doesn't prove the API sets the **right** tenant, or decides who may write. That's lesson 05.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| The runtime role sees all three rows | Connected as `postgres`, or `tenant_api` has `BYPASSRLS` | Check `SELECT current_user`; recreate the role with `NOBYPASSRLS` |
| A scoped `SELECT` returns 0 rows | `set_config` ran outside the transaction (`is_local` true but no `BEGIN`), or a typo in the setting name | `BEGIN` first; the name must be exactly `switchyard.tenant` in both places |
| `permission denied for schema tenant_lab` | The `GRANT USAGE ON SCHEMA` line is missing | Apply the whole schema file |
| `role "tenant_api" does not exist` when applying the schema | Step 3 skipped | Create the role, then start again with a fresh container |
| `docker: Error response from daemon: Conflict. The container name "/tenant-pg" is already in use` | A container from an earlier attempt | `docker rm -fv tenant-pg`, then step 1 |

Read more: PostgreSQL documentation, [Row Security Policies](https://www.postgresql.org/docs/17/ddl-rowsecurity.html), and [`set_config`](https://www.postgresql.org/docs/17/functions-admin.html) under "Configuration Settings Functions".
