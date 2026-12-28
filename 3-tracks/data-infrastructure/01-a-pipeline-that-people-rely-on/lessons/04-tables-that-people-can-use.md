# 04 Tables that people can use

## The problem

You have 84,600 raw lines. The finance team wants an invoice, support wants to know why it's so high, and somebody will want a chart. If each of them starts from the raw lines, each will remove the duplicates in another way, or not at all, and three meetings later nobody knows which number is right.

And there's a trap in the data. Sorting cost 120 a unit until 7 November, and 150 from then on. If you store only today's price, then a report about the first week changes, weeks later, without anybody touching it.

## The mental model

- **A fact table** has one row for each thing that happened and can be counted: here, one finished job. It has numbers to add up, and keys. It grows every day.
- **A dimension table** describes the things that the keys point to: a customer, a price. It's small, and you join it to put names on numbers.
- Facts in the middle, dimensions around it. That's a **star**, and its great advantage is that everybody who has seen one can read the next.
- **Dimensions change.** If you overwrite the old value, you rewrite the past. Instead, keep one row for each *period* in which a value was true, with `valid_from` and `valid_to`. (You'll hear this called a *slowly changing dimension of type 2*. Overwriting is type 1.)
- **Money is a whole number.** We count millionths of a dollar, *micros*, in integers. `0.1 + 0.2` isn't `0.3` in floating point, and an invoice has to add up.

## The pattern

Decide the grain first, and write it above the table. Join each fact to the version of the dimension that was true *when it happened*. Then store the result with the fact.

## Build it

### Step 1. The schema

Create `sql/schema.sql`:

<!-- file: sql/schema.sql -->
~~~sql
-- One row for each event that happened. The first copy that arrived.
create table if not exists events (
    event varchar, job bigint, tenant varchar, kind varchar, type varchar,
    happened timestamp, units bigint, sent timestamp, day date);

-- One row for each customer.
create or replace table dim_tenant as select tenant, name, country from 'data/tenants.csv';

-- One row for each kind of job and period in which its price was valid. valid_to isn't part of it.
create or replace table dim_price as
select kind, valid_from::timestamp as valid_from, micros,
       coalesce(lead(valid_from) over (partition by kind order by valid_from), date '9999-01-01')::timestamp as valid_to
from 'data/prices.csv';

-- What a finished job costs. The rules for billing are here, and nowhere else.
create or replace view usage_lines as
select e.day, e.job, e.tenant, e.kind, e.units, p.micros as price, e.units * p.micros as amount
from events e
left join dim_price p on p.kind = e.kind and e.happened >= p.valid_from and e.happened < p.valid_to
where e.type = 'finished';

-- One row for each finished job: the view's result, stored.
create table if not exists fact_usage as from usage_lines limit 0;
~~~

- **`valid_to`** isn't in the file. It's computed from the next row with `lead`, so two periods can't overlap, and there can't be a hole between them.
- **`>=` and `<`**: each moment belongs to exactly one period. With `between`, a job that finished at midnight sharp would match two prices, and appear twice.
- **`left join`** to the price. If a kind has no price, we want a row with an empty amount that a check can find. An inner join would give the work away for free, and tell nobody.
- **The view** holds the rules, and the table holds the results. You'll see why both exist when you run it again, in lesson 06.

### Step 2. Fill it

Create `sql/fill.sql`. It does everything from the start, and it's fine for now:

<!-- file: sql/fill.sql -->
~~~sql
delete from events;
insert into events
select *, happened::date as day
from read_json('lake/raw/*/*.jsonl', format = 'newline_delimited', columns = {
    event: 'VARCHAR', job: 'BIGINT', tenant: 'VARCHAR', kind: 'VARCHAR',
    type: 'VARCHAR', happened: 'TIMESTAMP', units: 'BIGINT', sent: 'TIMESTAMP'})
qualify row_number() over (partition by event order by sent) = 1;

delete from fact_usage;
insert into fact_usage from usage_lines;
~~~

`day` is the day on which something *happened*, not the one on which it arrived, and we bill a job on the day it finished. All times are in UTC. A "day" without a time zone is a bug waiting for a customer in Tokyo.

<!-- run: uv run duckdb warehouse.duckdb -f sql/schema.sql -f sql/fill.sql && uv run duckdb warehouse.duckdb -c "from dim_price order by kind, valid_from" && uv run duckdb warehouse.duckdb -c "from fact_usage order by day, job limit 3" -->

~~~bash
uv run duckdb warehouse.duckdb -f sql/schema.sql -f sql/fill.sql
uv run duckdb warehouse.duckdb -c "from dim_price order by kind, valid_from"
uv run duckdb warehouse.duckdb -c "from fact_usage order by day, job limit 3"
~~~

~~~text
$ uv run duckdb warehouse.duckdb -f sql/schema.sql -f sql/fill.sql
$ uv run duckdb warehouse.duckdb -c "from dim_price order by kind, valid_from"
┌──────────┬─────────────────────┬────────┬─────────────────────┐
│   kind   │     valid_from      │ micros │      valid_to       │
│ varchar  │      timestamp      │ int64  │      timestamp      │
├──────────┼─────────────────────┼────────┼─────────────────────┤
│ checksum │ 2026-01-01 00:00:00 │     40 │ 9999-01-01 00:00:00 │
│ compress │ 2026-01-01 00:00:00 │     90 │ 9999-01-01 00:00:00 │
│ sort     │ 2026-01-01 00:00:00 │    120 │ 2026-11-08 00:00:00 │
│ sort     │ 2026-11-08 00:00:00 │    150 │ 9999-01-01 00:00:00 │
└──────────┴─────────────────────┴────────┴─────────────────────┘
$ uv run duckdb warehouse.duckdb -c "from fact_usage order by day, job limit 3"
┌────────────┬───────┬─────────┬──────────┬───────┬───────┬────────┐
│    day     │  job  │ tenant  │   kind   │ units │ price │ amount │
│    date    │ int64 │ varchar │ varchar  │ int64 │ int64 │ int64  │
├────────────┼───────┼─────────┼──────────┼───────┼───────┼────────┤
│ 2026-11-01 │     0 │ grove   │ compress │    46 │    90 │   4140 │
│ 2026-11-01 │     1 │ birch   │ checksum │     3 │    40 │    120 │
│ 2026-11-01 │     2 │ birch   │ checksum │     2 │    40 │     80 │
└────────────┴───────┴─────────┴──────────┴───────┴───────┴────────┘
~~~

### Step 3. The invoice

Create `sql/invoice.sql`:

<!-- file: sql/invoice.sql -->
~~~sql
select t.name, count(*) as jobs, sum(f.units) as units,
       printf('%.2f', sum(f.amount) / 1e6) as dollars
from fact_usage f
join dim_tenant t using (tenant)
group by t.name
order by sum(f.amount) desc;
~~~

<!-- run: uv run duckdb warehouse.duckdb -f sql/invoice.sql -->

~~~bash
uv run duckdb warehouse.duckdb -f sql/invoice.sql
~~~

~~~text
$ uv run duckdb warehouse.duckdb -f sql/invoice.sql
┌────────────────┬───────┬────────┬─────────┐
│      name      │ jobs  │ units  │ dollars │
│    varchar     │ int64 │ int128 │ varchar │
├────────────────┼───────┼────────┼─────────┤
│ Acme Robotics  │  8029 │ 408175 │ 48.62   │
│ Birch Health   │  4929 │ 253731 │ 30.36   │
│ Cobalt Games   │  3691 │ 185478 │ 21.90   │
│ Delta Maps     │  3160 │ 161780 │ 19.20   │
│ Ember Energy   │  2709 │ 140896 │ 16.86   │
│ Fjord Shipping │  2108 │ 103769 │ 12.23   │
│ Grove Foods    │  1343 │  70920 │ 8.57    │
│ Harbor Bank    │   840 │  43191 │ 5.13    │
└────────────────┴───────┴────────┴─────────┘
~~~

That's the whole query: one fact, one dimension, no rules. Anybody can write it, and everybody gets the same result. Division into dollars happens once, at the very end, for the eyes.

### Step 4. Round once

Customers pay in cents. Where do you round? Try both:

<!-- run: uv run duckdb warehouse.duckdb -c " select tenant, round(sum(amount) / 1e4)::bigint as cents_rounded_once, sum(round(amount / 1e4))::bigint as cents_rounded_per_job from fact_usage group by tenant order by tenant" -->

~~~bash
uv run duckdb warehouse.duckdb -c "
  select tenant,
         round(sum(amount) / 1e4)::bigint as cents_rounded_once,
         sum(round(amount / 1e4))::bigint as cents_rounded_per_job
  from fact_usage group by tenant order by tenant"
~~~

~~~text
$ uv run duckdb warehouse.duckdb -c "
  select tenant,
         round(sum(amount) / 1e4)::bigint as cents_rounded_once,
         sum(round(amount / 1e4))::bigint as cents_rounded_per_job
  from fact_usage group by tenant order by tenant"
┌─────────┬────────────────────┬───────────────────────┐
│ tenant  │ cents_rounded_once │ cents_rounded_per_job │
│ varchar │       int64        │         int64         │
├─────────┼────────────────────┼───────────────────────┤
│ acme    │               4862 │                  4233 │
│ birch   │               3036 │                  2645 │
│ cobalt  │               2190 │                  1891 │
│ delta   │               1920 │                  1656 │
│ ember   │               1686 │                  1458 │
│ fjord   │               1223 │                  1039 │
│ grove   │                857 │                   742 │
│ harbor  │                513 │                   438 │
└─────────┴────────────────────┴───────────────────────┘
~~~

A checksum job costs less than a tenth of a cent. Rounded one by one, all of them are free. Neither column is "the right one" by nature. But the invoice and the list of jobs behind it must agree, so the rule has to be decided, and written down in one place.

## Break it

What does the report look like if you only keep the current price? Compare:

<!-- run: uv run duckdb warehouse.duckdb -c " with today as (select kind, micros from dim_price where valid_to > timestamp '2027-01-01') select f.day, sum(f.amount) as with_history, sum(f.units * t.micros) as with_todays_price, sum(f.units * t.micros) - sum(f.amount) as wrong_by from fact_usage f join today t using (kind) where f.day between date '2026-11-06' and date '2026-11-09' group by f.day order by f.day" -->

~~~bash
uv run duckdb warehouse.duckdb -c "
  with today as (select kind, micros from dim_price where valid_to > timestamp '2027-01-01')
  select f.day, sum(f.amount) as with_history, sum(f.units * t.micros) as with_todays_price,
         sum(f.units * t.micros) - sum(f.amount) as wrong_by
  from fact_usage f join today t using (kind)
  where f.day between date '2026-11-06' and date '2026-11-09'
  group by f.day order by f.day"
~~~

~~~text
$ uv run duckdb warehouse.duckdb -c "
  with today as (select kind, micros from dim_price where valid_to > timestamp '2027-01-01')
  select f.day, sum(f.amount) as with_history, sum(f.units * t.micros) as with_todays_price,
         sum(f.units * t.micros) - sum(f.amount) as wrong_by
  from fact_usage f join today t using (kind)
  where f.day between date '2026-11-06' and date '2026-11-09'
  group by f.day order by f.day"
┌────────────┬──────────────┬───────────────────┬──────────┐
│    day     │ with_history │ with_todays_price │ wrong_by │
│    date    │    int128    │      int128       │  int128  │
├────────────┼──────────────┼───────────────────┼──────────┤
│ 2026-11-06 │     10514670 │          12588870 │  2074200 │
│ 2026-11-07 │     10677600 │          12812070 │  2134470 │
│ 2026-11-08 │     13194630 │          13194630 │        0 │
│ 2026-11-09 │     12896510 │          12896510 │        0 │
└────────────┴──────────────┴───────────────────┴──────────┘
~~~

From the 8th on, both agree. So on the day on which somebody tests the new price, everything looks right. The first week is wrong by a fifth, and it was right yesterday.

Now the opposite mistake, a dimension with two rows for one moment. Suppose that somebody types `valid_from` and `valid_to` by hand, and the periods overlap by a day:

<!-- run: uv run duckdb warehouse.duckdb -c " with typed(kind, valid_from, valid_to, micros) as (values ('sort', date '2026-01-01', date '2026-11-08', 120), ('sort', date '2026-11-07', date '9999-01-01', 150)) select day, count(*) as lines, count(distinct job) as jobs from events e join typed p on p.kind = e.kind and e.happened >= p.valid_from and e.happened < p.valid_to where e.type = 'finished' and day between '2026-11-06' and '2026-11-08' group by day order by day" -->

~~~bash
uv run duckdb warehouse.duckdb -c "
  with typed(kind, valid_from, valid_to, micros) as (values
    ('sort', date '2026-01-01', date '2026-11-08', 120), ('sort', date '2026-11-07', date '9999-01-01', 150))
  select day, count(*) as lines, count(distinct job) as jobs
  from events e join typed p on p.kind = e.kind and e.happened >= p.valid_from and e.happened < p.valid_to
  where e.type = 'finished' and day between '2026-11-06' and '2026-11-08' group by day order by day"
~~~

~~~text
$ uv run duckdb warehouse.duckdb -c "
  with typed(kind, valid_from, valid_to, micros) as (values
    ('sort', date '2026-01-01', date '2026-11-08', 120), ('sort', date '2026-11-07', date '9999-01-01', 150))
  select day, count(*) as lines, count(distinct job) as jobs
  from events e join typed p on p.kind = e.kind and e.happened >= p.valid_from and e.happened < p.valid_to
  where e.type = 'finished' and day between '2026-11-06' and '2026-11-08' group by day order by day"
┌────────────┬───────┬───────┐
│    day     │ lines │ jobs  │
│    date    │ int64 │ int64 │
├────────────┼───────┼───────┤
│ 2026-11-06 │   641 │   641 │
│ 2026-11-07 │  1266 │   633 │
│ 2026-11-08 │   673 │   673 │
└────────────┴───────┴───────┘
~~~

On the 7th, every sort was billed twice, at two prices. It's the doubled join of lesson 01 again, for one day only.

## Check it

Create `sql/check_tables.sql`. Every line counts something that must not exist:

<!-- file: sql/check_tables.sql -->
~~~sql
select 'jobs billed twice' as what, count(*) as wrong from (select job from fact_usage group by job having count(*) > 1)
union all select 'jobs not billed', count(*) from (from events where type = 'finished') e anti join fact_usage f using (job)
union all select 'lines without a price', count(*) from fact_usage where amount is null
union all select 'lines without a customer', count(*) from fact_usage f anti join dim_tenant t using (tenant)
union all select 'periods that overlap', count(*) from dim_price a join dim_price b
    on a.kind = b.kind and a.valid_from < b.valid_from and a.valid_to > b.valid_from;
~~~

<!-- run: uv run duckdb warehouse.duckdb -f sql/check_tables.sql -->

~~~bash
uv run duckdb warehouse.duckdb -f sql/check_tables.sql
~~~

~~~text
$ uv run duckdb warehouse.duckdb -f sql/check_tables.sql
┌──────────────────────────┬───────┐
│           what           │ wrong │
│         varchar          │ int64 │
├──────────────────────────┼───────┤
│ jobs billed twice        │     0 │
│ jobs not billed          │     0 │
│ lines without a price    │     0 │
│ lines without a customer │     0 │
│ periods that overlap     │     0 │
└──────────────────────────┴───────┘
~~~

<!-- run: test "$(uv run duckdb -csv -noheader warehouse.duckdb -f sql/check_tables.sql | cut -d, -f2 | sort -u)" = 0 -->

**Explain it:** What's the grain of `fact_usage`? Why does the price come from a period and not from the newest row? Why `<` and not `<=` for `valid_to`? What would an inner join to `dim_price` hide? Why are amounts integers? Who has to decide where to round: you?

**Read.** Kimball's [design tip on slowly changing dimensions](https://www.kimballgroup.com/2008/08/slowly-changing-dimensions/), the first of its two parts. Which type overwrites, and what does the article say you lose? Then DuckDB's page on the [`ASOF` join](https://duckdb.org/docs/stable/guides/sql_features/asof_join), which finds the newest row that isn't younger than the fact. Rewrite `usage_lines` with it. Which of the two versions still notices a kind without a price?

You filled the tables once, after everything had arrived. In life, the invoice for Tuesday is due on Wednesday, and some of Tuesday's events arrive on Thursday. That's lesson 05.
