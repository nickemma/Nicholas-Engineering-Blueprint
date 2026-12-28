# 07 Transformations as code

## The problem

`usage/build.py` has two transformations in it. A real warehouse has two hundred, written by twenty people. Which must run first? Which tables does a change in `dim_price` affect? Who checks that a key is unique, in each of them? You can write a program for that. Everybody did, and then most of them moved to the same one.

**dbt** runs a folder of `SELECT` statements. You write the queries. It finds the order, writes the `CREATE`, `INSERT` and `MERGE` around them, and tests the results. In many teams it *is* the pipeline. So you should know what it does for you, and what it only seems to.

## The mental model

- A **model** is a file with one `SELECT`. Its name is the table's name.
- **`ref('other')`** names another model. From these references dbt builds the graph, and so the order. You never write it down.
- A **materialization** says what becomes of the query: a `view`, a `table` that's built whole each time, or `incremental`, which only adds or replaces some rows.
- A **test** is a query that must return no rows. That's all it is.
- The templates (`{{ ... }}`) are filled in before the database sees anything. **What runs is plain SQL**, and you can read it in `target/`.

## The pattern

Write the query as if it were for the whole table. Then make it incremental, and prove that both ways give the same rows.

## Build it

### Step 1. A project

<!-- file: dbt/dbt_project.yml -->
~~~yaml
name: usage
version: "1.0"
profile: usage
model-paths: [models]
test-paths: [tests]
flags:
  send_anonymous_usage_stats: false
~~~

<!-- file: dbt/profiles.yml -->
~~~yaml
usage:
  target: lab
  outputs:
    lab:
      type: duckdb
      path: ../models.duckdb
      threads: 2
~~~

<!-- append: .gitignore -->
~~~text
/dbt/target/
/dbt/logs/
/dbt/.user.yml
~~~

`profiles.yml` says where the database is. Teams have several targets in it: one for each developer, and one for production.

### Step 2. The first model

Create `dbt/models/stg_events.sql`. "Staging" models clean one source, and do nothing else:

<!-- file: dbt/models/stg_events.sql -->
~~~sql
{{ config(materialized='incremental', unique_key='event', incremental_strategy='merge',
          merge_update_columns=['event']) }}

select event, job, tenant, kind, type, happened, units, sent, happened::date as day,
       filename as file, timestamp '{{ run_started_at.strftime("%Y-%m-%d %H:%M:%S.%f") }}' as loaded
from read_json('../lake/raw/*/*.jsonl', format = 'newline_delimited', filename = true, columns = {
    event: 'VARCHAR', job: 'BIGINT', tenant: 'VARCHAR', kind: 'VARCHAR',
    type: 'VARCHAR', happened: 'TIMESTAMP', units: 'BIGINT', sent: 'TIMESTAMP'})
{% if is_incremental() %}
where filename not in (select file from {{ this }})
{% endif %}
qualify row_number() over (partition by event order by sent) = 1
~~~

- **`is_incremental()`** is false on the first run and with `--full-refresh`. Otherwise the table exists, and `{{ this }}` is its name.
- **`merge`** with `unique_key` finds events that we have already. For those we want to change nothing. dbt has no setting for "insert only", so we let it set `event` to what it is.
- **`loaded`** is the time at which this *run* started, and the same for all rows of a run. The next model needs it.

### Step 3. Which days?

Create `dbt/models/dim_price.sql` and `dbt/models/fact_usage.sql`:

<!-- file: dbt/models/dim_price.sql -->
~~~sql
{{ config(materialized='table') }}

select kind, valid_from::timestamp as valid_from, micros,
       coalesce(lead(valid_from) over (partition by kind order by valid_from), date '9999-01-01')::timestamp as valid_to
from read_csv('../data/prices.csv')
~~~

<!-- file: dbt/models/fact_usage.sql -->
~~~sql
{{ config(materialized='incremental', unique_key='day', incremental_strategy='delete+insert') }}

select e.day, e.job, e.tenant, e.kind, e.units, p.micros as price,
       case when e.day >= date '2026-11-08' then greatest(e.units, 5) else e.units end * p.micros as amount,
       timestamp '{{ run_started_at.strftime("%Y-%m-%d %H:%M:%S.%f") }}' as built
from {{ ref('stg_events') }} e
left join {{ ref('dim_price') }} p on p.kind = e.kind and e.happened >= p.valid_from and e.happened < p.valid_to
where e.type = 'finished'
{% if is_incremental() %}
  -- every day with an event that was loaded after the newest build
  and e.day in (select day from {{ ref('stg_events') }} where loaded > (select max(built) from {{ this }}))
{% endif %}
~~~

It's lesson 05 in dbt's words. `delete+insert` with the key `day` deletes all rows of each day that the query returns, and inserts the new ones: it replaces whole days. `unique_key` is a misleading name here, because the day isn't unique at all.

### Step 4. Tests

Create `dbt/models/models.yml`. It describes the tables, and the four built-in tests:

<!-- file: dbt/models/models.yml -->
~~~yaml
models:
  - name: stg_events
    description: One row for each event that happened. The first copy that arrived.
    columns:
      - name: event
        data_tests: [unique, not_null]
      - name: type
        data_tests:
          - accepted_values: {arguments: {values: [submitted, started, finished, failed]}}
  - name: dim_price
    description: One row for each kind of job and period in which its price was valid.
  - name: fact_usage
    description: One row for each finished job, on the day on which it finished.
    columns:
      - name: job
        data_tests: [unique, not_null]
      - name: amount
        data_tests: [not_null]
      - name: kind
        data_tests:
          - relationships: {arguments: {to: ref('dim_price'), field: kind}}
~~~

And one of your own. A file in `tests/` is a query that must find nothing:

<!-- file: dbt/tests/every_finished_job_is_billed.sql -->
~~~sql
select job from {{ ref('stg_events') }} where type = 'finished'
except
select job from {{ ref('fact_usage') }}
~~~

### Step 5. Run it

`dbt build` runs each model and then its tests, before it goes on to the next:

~~~bash
cd dbt && uv run dbt --no-use-colors build | cut -c 11- | grep -E '^[0-9]+ of|Done'
~~~

~~~text
$ cd dbt && uv run dbt --no-use-colors build | cut -c 11- | grep -E '^[0-9]+ of|Done'
2 of 11 START sql incremental model main.stg_events ............................ [RUN]
1 of 11 START sql table model main.dim_price ................................... [RUN]
1 of 11 OK created sql table model main.dim_price .............................. [OK 4 in 0.21s]
2 of 11 OK created sql incremental model main.stg_events ....................... [OK 83719 in 0.30s]
3 of 11 START test accepted_values_stg_events_type__submitted__started__finished__failed  [RUN]
4 of 11 START test not_null_stg_events_event ................................... [RUN]
4 of 11 PASS not_null_stg_events_event ......................................... [PASS in 0.05s]
3 of 11 PASS accepted_values_stg_events_type__submitted__started__finished__failed  [PASS in 0.06s]
5 of 11 START test unique_stg_events_event ..................................... [RUN]
5 of 11 PASS unique_stg_events_event ........................................... [PASS in 0.03s]
6 of 11 START sql incremental model main.fact_usage ............................ [RUN]
6 of 11 OK created sql incremental model main.fact_usage ....................... [OK 26810 in 0.04s]
8 of 11 START test not_null_fact_usage_amount .................................. [RUN]
7 of 11 START test every_finished_job_is_billed ................................ [RUN]
8 of 11 PASS not_null_fact_usage_amount ........................................ [PASS in 0.03s]
9 of 11 START test not_null_fact_usage_job ..................................... [RUN]
7 of 11 PASS every_finished_job_is_billed ...................................... [PASS in 0.02s]
10 of 11 START test relationships_fact_usage_kind__kind__ref_dim_price_ ........ [RUN]
9 of 11 PASS not_null_fact_usage_job ........................................... [PASS in 0.04s]
11 of 11 START test unique_fact_usage_job ...................................... [RUN]
10 of 11 PASS relationships_fact_usage_kind__kind__ref_dim_price_ .............. [PASS in 0.03s]
11 of 11 PASS unique_fact_usage_job ............................................ [PASS in 0.02s]
Done. PASS=11 WARN=0 ERROR=0 SKIP=0 NO-OP=0 REUSED=0 TOTAL=11
~~~

<!-- run: cd dbt && uv run dbt build -->

Find the order in the output. You never wrote it down. Now look at what it *really* did:

<!-- run: grep -v '^ *$' dbt/target/compiled/usage/models/models.yml/unique_fact_usage_job.sql && cd dbt && uv run dbt run --select fact_usage > /dev/null && grep -v '^ *$' target/run/usage/models/fact_usage.sql -->

~~~bash
grep -v '^ *$' dbt/target/compiled/usage/models/models.yml/unique_fact_usage_job.sql
cd dbt && uv run dbt run --select fact_usage > /dev/null && grep -v '^ *$' target/run/usage/models/fact_usage.sql
~~~

~~~text
$ grep -v '^ *$' dbt/target/compiled/usage/models/models.yml/unique_fact_usage_job.sql
select
    job as unique_field,
    count(*) as n_records
from "models"."main"."fact_usage"
where job is not null
group by job
having count(*) > 1
$ cd dbt && uv run dbt run --select fact_usage > /dev/null && grep -v '^ *$' target/run/usage/models/fact_usage.sql
            delete from "models"."main"."fact_usage"
            where (
                day) in (
                select (day)
                from "fact_usage__dbt_tmp20261227193926146524"
            );
    insert into "models"."main"."fact_usage" ("day", "job", "tenant", "kind", "units", "price", "amount", "built")
    (
        select "day", "job", "tenant", "kind", "units", "price", "amount", "built"
        from "fact_usage__dbt_tmp20261227193926146524"
    )
~~~

A `unique` test is a `group by` with a `having`. An incremental model is a `delete` and an `insert`. You've written both by hand. dbt just doesn't get tired of it.

### Step 6. The same numbers

Compare with your own build:

<!-- run: uv run duckdb -c "attach 'warehouse.duckdb' as mine; attach 'models.duckdb' as dbt; select count(*) as rows_that_differ from ( (select day, job, tenant, kind, units, price, amount from mine.fact_usage except select day, job, tenant, kind, units, price, amount from dbt.fact_usage) union all (select day, job, tenant, kind, units, price, amount from dbt.fact_usage except select day, job, tenant, kind, units, price, amount from mine.fact_usage))" -->

~~~bash
uv run duckdb -c "attach 'warehouse.duckdb' as mine; attach 'models.duckdb' as dbt;
  select count(*) as rows_that_differ from (
    (select day, job, tenant, kind, units, price, amount from mine.fact_usage except select day, job, tenant, kind, units, price, amount from dbt.fact_usage)
    union all
    (select day, job, tenant, kind, units, price, amount from dbt.fact_usage except select day, job, tenant, kind, units, price, amount from mine.fact_usage))"
~~~

~~~text
$ uv run duckdb -c "attach 'warehouse.duckdb' as mine; attach 'models.duckdb' as dbt;
  select count(*) as rows_that_differ from (
    (select day, job, tenant, kind, units, price, amount from mine.fact_usage except select day, job, tenant, kind, units, price, amount from dbt.fact_usage)
    union all
    (select day, job, tenant, kind, units, price, amount from dbt.fact_usage except select day, job, tenant, kind, units, price, amount from mine.fact_usage))"
┌──────────────────┐
│ rows_that_differ │
│      int64       │
├──────────────────┤
│                0 │
└──────────────────┘
~~~

## Break it

Nearly every tutorial makes a model incremental with a filter like this one: *only rows that are newer than the newest one I have.* Try it. Replace the filter in `fact_usage.sql`:

<!-- edit: dbt/models/fact_usage.sql -->
~~~sql
  and e.day in (select day from {{ ref('stg_events') }} where loaded > (select max(built) from {{ this }}))
~~~
~~~sql
  and e.day >= (select max(day) from {{ this }})
~~~

Then live through three days, and check after each:

~~~bash
rm -rf lake models.duckdb && uv run python -m usage.produce 2026-11-04 > /dev/null
for day in 04 05 06; do
  uv run python -m usage.collect
  (cd dbt && uv run dbt build | grep -oE 'Got .* result.*|PASS=.*')
  uv run python -m usage.produce 2026-11-$day 2026-11-0$((10#$day + 1)) > /dev/null
done
~~~

~~~text
$ rm -rf lake models.duckdb && uv run python -m usage.produce 2026-11-04 > /dev/null
$ for day in 04 05 06; do
  uv run python -m usage.collect
  (cd dbt && uv run dbt build | grep -oE 'Got .* result.*|PASS=.*')
  uv run python -m usage.produce 2026-11-$day 2026-11-0$((10#$day + 1)) > /dev/null
done
18131 new records
PASS=11 WARN=0 ERROR=0 SKIP=0 NO-OP=0 REUSED=0 TOTAL=11
6065 new records
Got 1 result, configured to fail if != 0
PASS=10 WARN=0 ERROR=1 SKIP=0 NO-OP=0 REUSED=0 TOTAL=11
5801 new records
Got 5 results, configured to fail if != 0
PASS=10 WARN=0 ERROR=1 SKIP=0 NO-OP=0 REUSED=0 TOTAL=11
~~~

<!-- run: rm -rf lake models.duckdb && uv run python -m usage.produce 2026-11-04 && uv run python -m usage.collect && (cd dbt && uv run dbt build) && uv run python -m usage.produce 2026-11-04 2026-11-05 && uv run python -m usage.collect && ! (cd dbt && uv run dbt build > ../broken.txt) && grep -q 'every_finished_job_is_billed' broken.txt && rm broken.txt -->

Late events belong to days that lie *before* the newest one, so the filter never picks them up. Only your own test noticed. All of dbt's built-in tests pass: every key is unique, no value is empty, and all of them are true about the rows that *are* there. They can't see what's missing.

Put the right filter back:

<!-- edit: dbt/models/fact_usage.sql -->
~~~sql
  and e.day >= (select max(day) from {{ this }})
~~~
~~~sql
  and e.day in (select day from {{ ref('stg_events') }} where loaded > (select max(built) from {{ this }}))
~~~

## Check it

An incremental model must equal a full one. So after a few days of small steps, compare the fingerprint with `--full-refresh`. Create `dbt/same.sh`:

<!-- file: dbt/same.sh -->
~~~sh
#!/bin/bash
# Two builds in small steps, and one from nothing. Both must give the same rows.
set -euo pipefail
cd "$(dirname "$0")"
print() { uv run duckdb -csv -noheader ../models.duckdb -c "select count(*), bit_xor(hash(day, job, tenant, units, amount)) from fact_usage"; }
rm -rf ../lake ../models.duckdb
(cd .. && uv run python -m usage.produce 2026-11-05 && uv run python -m usage.collect)
uv run dbt build --quiet
(cd .. && uv run python -m usage.produce 2026-11-05 2026-11-08 && uv run python -m usage.collect)
uv run dbt build --quiet
steps=$(print)
uv run dbt build --quiet --full-refresh
echo "in steps: $steps   from nothing: $(print)"
[ "$steps" = "$(print)" ]
~~~

<!-- run: bash dbt/same.sh -->

~~~bash
bash dbt/same.sh
~~~

~~~text
$ bash dbt/same.sh
24196 records sent to FileLog
24196 new records
17902 records sent to FileLog
17902 new records
in steps: 13328,8642997736061315440   from nothing: 13328,8642997736061315440
~~~

**Explain it:** How does dbt know the order? What does `is_incremental()` change, and when is it false? What does `delete+insert` delete? Why does the common filter lose events, and why did three kinds of built-in tests not notice? What must be true of a source before `merge` is safe?

**About versions.** This module uses dbt Core 1.12, which is open source under Apache 2.0. In 2026, dbt Labs released v2, rewritten in Rust. It reads the same kind of project. Its main program has a proprietary licence, and there's a smaller open-source one. Models, `ref`, tests and materializations, the things you learned here, are the same in both.

**Read.** dbt's documentation on [incremental models](https://docs.getdbt.com/docs/build/incremental-models), up to and including "Defining a unique key". Find the filter in its example. Which assumption about the events does it make?

Everything runs with two commands now. But you still type them. Lesson 08 hands that to a scheduler, and then takes the scheduler away.
