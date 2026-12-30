# 01 Ask the events a question

## The problem

"How much work did each customer use?" It sounds like one line of SQL, and it is. Then somebody asks for the customers' e-mail addresses in the same report. You join one more table, the query still runs, the numbers still look like numbers, and three customers are now billed two or three times over.

Nothing failed. No error, no warning. This is the most common bug in the whole field, and you'll learn to see it before you run the query.

## The mental model

- A table is a set of rows. **Every table has a grain:** what exactly one row stands for. "One event." "One customer." "One e-mail address of a customer." If you can't finish that sentence, you can't trust a sum over the table.
- **`WHERE`** keeps rows. **`GROUP BY`** folds many rows into one, so it changes the grain. **`HAVING`** keeps folded rows.
- **A join pairs rows.** For each row on the left, it finds *every* row on the right that matches. No match: the row disappears (or, with `LEFT JOIN`, stays with empty columns). Three matches: the row is there three times.
- **`NULL` means "not known"**, and comparing anything with it gives "not known" too. `WHERE` only keeps rows for which the answer is *yes*.

SQL is written in one order and evaluated in another: `FROM` and `JOIN`, `WHERE`, `GROUP BY`, `HAVING`, `SELECT`, `ORDER BY`, `LIMIT`. That's why you can't use a sum in `WHERE`: there aren't any groups yet.

## The pattern

Say the grain of each table aloud. Then say the grain of the result. If a join can add rows on the way, either fold the right side first, or don't join.

## Build it

### Step 1. Load the files

Create `sql/load.sql`:

<!-- file: sql/load.sql -->
~~~sql
create or replace table raw_events as
select * from read_json('data/events.jsonl', format = 'newline_delimited', columns = {
    event: 'VARCHAR', job: 'BIGINT', tenant: 'VARCHAR', kind: 'VARCHAR',
    type: 'VARCHAR', happened: 'TIMESTAMP', units: 'BIGINT', sent: 'TIMESTAMP'});
create or replace table tenants as select * from 'data/tenants.csv';
create or replace table contacts as select * from 'data/contacts.csv';
create or replace table prices as select * from 'data/prices.csv';
~~~

DuckDB reads the files directly. We name the columns and their types, so that a strange file is an error here, and not a surprise three queries later.

<!-- run: uv run duckdb play.duckdb -f sql/load.sql && uv run duckdb play.duckdb -c "select * from raw_events limit 4" && uv run duckdb play.duckdb -c "select type, count(*) as events, count(units) as with_units from raw_events group by type order by events desc" -->

~~~bash
uv run duckdb play.duckdb -f sql/load.sql
uv run duckdb play.duckdb -c "select * from raw_events limit 4"
uv run duckdb play.duckdb -c "select type, count(*) as events, count(units) as with_units from raw_events group by type order by events desc"
~~~
~~~text
$ uv run duckdb play.duckdb -f sql/load.sql
$ uv run duckdb play.duckdb -c "select * from raw_events limit 4"
┌───────────────────┬───────┬─────────┬──────────┬───────────┬─────────────────────────┬───────┬─────────────────────────┐
│       event       │  job  │ tenant  │   kind   │   type    │        happened         │ units │          sent           │
│      varchar      │ int64 │ varchar │ varchar  │  varchar  │        timestamp        │ int64 │        timestamp        │
├───────────────────┼───────┼─────────┼──────────┼───────────┼─────────────────────────┼───────┼─────────────────────────┤
│ 0000285-submitted │   285 │ birch   │ sort     │ submitted │ 2026-11-01 00:02:05.129 │  NULL │ 2026-11-01 00:02:05.374 │
│ 0000574-submitted │   574 │ birch   │ sort     │ submitted │ 2026-11-01 00:02:07.003 │  NULL │ 2026-11-01 00:02:07.145 │
│ 0000574-started   │   574 │ birch   │ sort     │ started   │ 2026-11-01 00:02:09.158 │  NULL │ 2026-11-01 00:02:09.717 │
│ 0000576-submitted │   576 │ acme    │ compress │ submitted │ 2026-11-01 00:02:14.374 │  NULL │ 2026-11-01 00:02:14.714 │
└───────────────────┴───────┴─────────┴──────────┴───────────┴─────────────────────────┴───────┴─────────────────────────┘
$ uv run duckdb play.duckdb -c "select type, count(*) as events, count(units) as with_units from raw_events group by type order by events desc"
┌───────────┬────────┬────────────┐
│   type    │ events │ with_units │
│  varchar  │ int64  │   int64    │
├───────────┼────────┼────────────┤
│ submitted │  28208 │          0 │
│ started   │  28197 │          0 │
│ finished  │  27082 │      27082 │
│ failed    │   1113 │          0 │
└───────────┴────────┴────────────┘
~~~

`count(*)` counts rows. `count(units)` counts rows in which `units` is known. Without a command, `uv run duckdb play.duckdb` gives you a prompt. Keep one open in a second terminal, and try things.

### Step 2. Rows that aren't there

How many events don't have exactly 100 units? Guess what these two print, and whether they add up to the number of events:

<!-- run: uv run duckdb play.duckdb -c "select count(*) from raw_events where units = 100" && uv run duckdb play.duckdb -c "select count(*) from raw_events where units <> 100" && uv run duckdb play.duckdb -c "select count(*) from raw_events where units is distinct from 100" -->

~~~bash
uv run duckdb play.duckdb -c "select count(*) from raw_events where units = 100"
uv run duckdb play.duckdb -c "select count(*) from raw_events where units <> 100"
uv run duckdb play.duckdb -c "select count(*) from raw_events where units is distinct from 100"
~~~
~~~text
$ uv run duckdb play.duckdb -c "select count(*) from raw_events where units = 100"
┌──────────────┐
│ count_star() │
│    int64     │
├──────────────┤
│           51 │
└──────────────┘
$ uv run duckdb play.duckdb -c "select count(*) from raw_events where units <> 100"
┌──────────────┐
│ count_star() │
│    int64     │
├──────────────┤
│        27031 │
└──────────────┘
$ uv run duckdb play.duckdb -c "select count(*) from raw_events where units is distinct from 100"
┌──────────────┐
│ count_star() │
│    int64     │
├──────────────┤
│        84549 │
└──────────────┘
~~~

A submitted event has no units. Is "not known" equal to 100? Not known. Is it different from 100? Not known either, so `WHERE` drops it both times. `is distinct from` treats `NULL` as a value of its own.

### Step 3. Fold

Create `sql/usage_by_tenant.sql`. Its grain is one row for each customer that finished a job:

<!-- file: sql/usage_by_tenant.sql -->
~~~sql
select tenant, count(*) as jobs, sum(units) as units
from raw_events
where type = 'finished'
group by tenant
having sum(units) > 0
order by units desc;
~~~

<!-- run: uv run duckdb play.duckdb -f sql/usage_by_tenant.sql -->

~~~bash
uv run duckdb play.duckdb -f sql/usage_by_tenant.sql
~~~
~~~text
$ uv run duckdb play.duckdb -f sql/usage_by_tenant.sql
┌─────────┬───────┬────────┐
│ tenant  │ jobs  │ units  │
│ varchar │ int64 │ int128 │
├─────────┼───────┼────────┤
│ acme    │  8103 │ 412440 │
│ birch   │  4975 │ 256469 │
│ cobalt  │  3735 │ 187761 │
│ delta   │  3198 │ 164059 │
│ ember   │  2736 │ 142453 │
│ fjord   │  2131 │ 105082 │
│ grove   │  1359 │  71598 │
│ harbor  │   845 │  43543 │
└─────────┴───────┴────────┘
~~~

Write down the units of `acme`. You'll need the number twice.

### Step 4. Join, and find who's missing

Nine customers signed up, and the table has eight rows. An inner join can't tell you who's missing, because it drops exactly the row that you're looking for. A `LEFT JOIN` keeps every row on its left:

<!-- run: uv run duckdb play.duckdb -c " select t.tenant, t.name, count(e.event) as finished from tenants t left join raw_events e on e.tenant = t.tenant and e.type = 'finished' group by t.tenant, t.name having count(e.event) = 0" -->

~~~bash
uv run duckdb play.duckdb -c "
  select t.tenant, t.name, count(e.event) as finished
  from tenants t
  left join raw_events e on e.tenant = t.tenant and e.type = 'finished'
  group by t.tenant, t.name having count(e.event) = 0"
~~~
~~~text
$ uv run duckdb play.duckdb -c "
  select t.tenant, t.name, count(e.event) as finished
  from tenants t
  left join raw_events e on e.tenant = t.tenant and e.type = 'finished'
  group by t.tenant, t.name having count(e.event) = 0"
┌─────────┬─────────────┬──────────┐
│ tenant  │    name     │ finished │
│ varchar │   varchar   │  int64   │
├─────────┼─────────────┼──────────┤
│ iris    │ Iris Optics │        0 │
└─────────┴─────────────┴──────────┘
~~~

Look at where `type = 'finished'` stands. Move it from `ON` to `WHERE`, and run it again. Iris Optics is gone: its one row has `NULL` for a type, and `WHERE` dropped it after the join had so carefully kept it. **A `WHERE` on the right side of a `LEFT JOIN` turns it back into an inner join.**

## Break it

Now the report with the e-mail addresses. Create `sql/report_wrong.sql`:

<!-- file: sql/report_wrong.sql -->
~~~sql
select t.name, string_agg(distinct c.email, ' ' order by c.email) as emails, sum(e.units) as units
from raw_events e
join tenants t on t.tenant = e.tenant
join contacts c on c.tenant = e.tenant
where e.type = 'finished'
group by t.name
order by units desc;
~~~

Before you run it: what's the grain of `contacts`? For which customers will the units change, and by how much?

<!-- run: uv run duckdb play.duckdb -f sql/report_wrong.sql -->

~~~bash
uv run duckdb play.duckdb -f sql/report_wrong.sql
~~~
~~~text
$ uv run duckdb play.duckdb -f sql/report_wrong.sql
┌────────────────┬──────────────────────────────────────────────────────────────┬────────┐
│      name      │                            emails                            │ units  │
│    varchar     │                           varchar                            │ int128 │
├────────────────┼──────────────────────────────────────────────────────────────┼────────┤
│ Acme Robotics  │ finance@acme.example ops@acme.example                        │ 824880 │
│ Cobalt Games   │ bills@cobalt.example build@cobalt.example cto@cobalt.example │ 563283 │
│ Birch Health   │ it@birch.example                                             │ 256469 │
│ Fjord Shipping │ bills@fjord.example it@fjord.example                         │ 210164 │
│ Delta Maps     │ data@delta.example                                           │ 164059 │
│ Ember Energy   │ ops@ember.example                                            │ 142453 │
│ Grove Foods    │ it@grove.example                                             │  71598 │
│ Harbor Bank    │ risk@harbor.example                                          │  43543 │
└────────────────┴──────────────────────────────────────────────────────────────┴────────┘
~~~

Compare `acme` with the number that you wrote down. Acme has two addresses, so every one of its events was paired twice. Cobalt Games has three, and overtook a bigger customer. Customers with one address are right, and those are the ones you'd probably have checked.

`sum(distinct e.units)` is what many people try next. It's worse: two jobs that both used 50 units now count as one.

Fold first, then join. Each side has one row for each customer before they meet. Create `sql/report.sql`:

<!-- file: sql/report.sql -->
~~~sql
with used as (          -- one row for each tenant with finished jobs
    select tenant, sum(units) as units
    from raw_events where type = 'finished' group by tenant
), addresses as (       -- one row for each tenant with an address
    select tenant, string_agg(email, ' ' order by email) as emails
    from contacts group by tenant
)
select t.name, a.emails, coalesce(u.units, 0) as units
from tenants t
left join used u using (tenant)
left join addresses a using (tenant)
order by units desc, t.name;
~~~

The names after `with` are subqueries that you can read from top to bottom. `coalesce` takes the first value that isn't `NULL`, so Iris Optics gets a zero.

<!-- run: uv run duckdb play.duckdb -f sql/report.sql -->

~~~bash
uv run duckdb play.duckdb -f sql/report.sql
~~~
~~~text
$ uv run duckdb play.duckdb -f sql/report.sql
┌────────────────┬──────────────────────────────────────────────────────────────┬────────┐
│      name      │                            emails                            │ units  │
│    varchar     │                           varchar                            │ int128 │
├────────────────┼──────────────────────────────────────────────────────────────┼────────┤
│ Acme Robotics  │ finance@acme.example ops@acme.example                        │ 412440 │
│ Birch Health   │ it@birch.example                                             │ 256469 │
│ Cobalt Games   │ bills@cobalt.example build@cobalt.example cto@cobalt.example │ 187761 │
│ Delta Maps     │ data@delta.example                                           │ 164059 │
│ Ember Energy   │ ops@ember.example                                            │ 142453 │
│ Fjord Shipping │ bills@fjord.example it@fjord.example                         │ 105082 │
│ Grove Foods    │ it@grove.example                                             │  71598 │
│ Harbor Bank    │ risk@harbor.example                                          │  43543 │
│ Iris Optics    │ hello@iris.example                                           │      0 │
└────────────────┴──────────────────────────────────────────────────────────────┴────────┘
~~~

## Check it

A total that must not change is the cheapest test there is. Create `sql/check_total.sql`:

<!-- file: sql/check_total.sql -->
~~~sql
-- Joining for a name must not change the amount of work.
create or replace temp macro finished() as table
    select * from raw_events where type = 'finished';
with totals as (
    select (select sum(units) from finished()) as before,
           (select sum(units) from finished() join tenants using (tenant)) as with_names,
           (select sum(units) from finished() join contacts using (tenant)) as with_contacts
)
select *, before = with_names as names_ok, before = with_contacts as contacts_ok from totals;
~~~

<!-- run: uv run duckdb play.duckdb -f sql/check_total.sql && uv run duckdb play.duckdb -c "select tenant, count(*) as addresses from contacts group by tenant having count(*) > 1 order by tenant" -->

~~~bash
uv run duckdb play.duckdb -f sql/check_total.sql
uv run duckdb play.duckdb -c "select tenant, count(*) as addresses from contacts group by tenant having count(*) > 1 order by tenant"
~~~
~~~text
$ uv run duckdb play.duckdb -f sql/check_total.sql
┌─────────┬────────────┬───────────────┬──────────┬─────────────┐
│ before  │ with_names │ with_contacts │ names_ok │ contacts_ok │
│ int128  │   int128   │    int128     │ boolean  │   boolean   │
├─────────┼────────────┼───────────────┼──────────┼─────────────┤
│ 1383405 │    1383405 │       2276449 │ true     │ false       │
└─────────┴────────────┴───────────────┴──────────┴─────────────┘
$ uv run duckdb play.duckdb -c "select tenant, count(*) as addresses from contacts group by tenant having count(*) > 1 order by tenant"
┌─────────┬───────────┐
│ tenant  │ addresses │
│ varchar │   int64   │
├─────────┼───────────┤
│ acme    │         2 │
│ cobalt  │         3 │
│ fjord   │         2 │
└─────────┴───────────┘
~~~

The second query is the one to run on *every* table before you join to it: is the key unique? If it returns rows, the join can multiply.

**Explain it:** What's the grain of `raw_events`, of `contacts`, and of `report.sql`? Why does `count(*)` give 1 and `count(e.event)` give 0 for a customer without jobs in a `LEFT JOIN`? Why can't `HAVING`'s condition go into `WHERE`? Why is `sum(distinct ...)` no cure for doubled rows?

**Read.** DuckDB's documentation on [`FROM` and `JOIN`](https://duckdb.org/docs/stable/sql/query_syntax/from), up to "Semi and Anti Joins". Which of those two answers "customers without a job" without any `HAVING`? Write it.

One thing is still wrong, even in `report.sql`. The generator sent some events twice, and each copy was counted. To see that, you have to compare rows with each other. That's lesson 02.
