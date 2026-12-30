# Review lab: totals for the customers' page

> Module: A pipeline that people rely on · Time: ~5 h · Builds on: lessons 01, 05, 08 and 09 · **Required:** the module isn't done until this lab's gate passes

<!-- continue: . -->

## The situation

Customers will get a page that shows what they've used this month. It has to load quickly, and a teammate worries that adding up `fact_usage` for each visit will be slow in a few years. So they've opened a pull request that keeps running totals: every night, the pipeline adds the new day.

The test passes, and so does the module's gate, which doesn't know about totals. The page will be the first thing that customers see of your work.

Your job is to decide whether it can merge. You'll work in this order, and the order matters:

1. Apply the pull request to your own code and check that its test passes.
2. **Review it.** Read the diff, run it, reproduce every problem you suspect, and write `REVIEW.md`.
3. Run the lab's gate on it. Compare what it found with what you found.
4. Fix the code until the gate passes.
5. Compare your review with a worked one.

Read [How to review a change](../../../review-labs/README.md) first, if you haven't yet. It explains blocking findings versus nits, why each finding needs a reproduction, and the format the gate checks.

**Don't read the lab's gate, its code or [its page](gate/review-lab.md), before you've written your review.** Each check is named after the problem it looks for, so reading them first gives the answers away.

## The pull request

> **#21 Running totals for the customers' page**
>
> Adds a table `totals` with one row for each customer and month, and a task that adds yesterday's usage to it after the check has passed.
>
> - It reads one day of `fact_usage`, so it takes the same time in five years.
> - It uses `MERGE`, so existing rows are updated and new customers get a row.
> - The e-mail address is in the table too. The page needs it, and this saves a join.
> - `DAY` can be given to add another day by hand, for example to fill the table the first time.
>
> **Testing:** `tests/test_totals.py` builds the warehouse, adds 15 days, and compares the totals with `fact_usage`. They're equal.

The diff, against the lab that lessons 00–09 leave you with:

<!-- file: pr-21.patch -->
~~~diff
diff --git a/airflow/dags/usage_daily.py b/airflow/dags/usage_daily.py
--- a/airflow/dags/usage_daily.py
+++ b/airflow/dags/usage_daily.py
@@ -17,7 +17,8 @@ def usage_daily():
     build = BashOperator(task_id="build", append_env=True, bash_command=LAB + "usage.build --now {{ ds }}",
                          env={"FAULT": "{{ 'deleted' if ds == '2026-11-05' and ti.try_number == 1 else '' }}"})
     check = BashOperator(task_id="check", bash_command=LAB + "usage.check")
-    arrive >> collect >> build >> check
+    totals = BashOperator(task_id="totals", bash_command=LAB + "usage.totals")
+    arrive >> collect >> build >> check >> totals
 
 
 usage_daily()
diff --git a/tests/test_totals.py b/tests/test_totals.py
new file mode 100644
--- /dev/null
+++ b/tests/test_totals.py
@@ -0,0 +1,17 @@
+from pathlib import Path
+
+from tests.test_build import every, lab, put  # noqa: F401
+from usage.build import build, connect
+from usage.totals import update
+
+
+def test_the_totals_match_the_facts(lab, every):  # noqa: F811
+    Path("data/contacts.csv").write_text("tenant,email\n" + "".join(f"{t},ops@{t}.example\n" for t in ("acme", "birch", "cobalt")))
+    put(0, every)
+    db = connect()
+    build(db)
+    for day in range(1, 16):
+        update(db, f"2026-11-{day:02}")
+    totals = db.execute("select tenant, jobs, units, round(dollars, 2) from totals where tenant = 'birch'").fetchall()
+    assert totals == db.execute("""
+        select tenant, count(*), sum(units), round(sum(amount) / 1e6, 2) from fact_usage where tenant = 'birch' group by tenant""").fetchall()
diff --git a/usage/totals.py b/usage/totals.py
new file mode 100644
--- /dev/null
+++ b/usage/totals.py
@@ -0,0 +1,34 @@
+"""Running totals for the customers' page: one row for each customer and month.
+
+usage: python -m usage.totals [DAY]      add the usage of one day, by default yesterday
+"""
+import sys
+from datetime import date, timedelta
+
+import duckdb
+
+SCHEMA = """
+    create table if not exists totals (
+        tenant varchar, month date, email varchar, jobs bigint, units bigint, dollars double, updated timestamp)"""
+
+ADD = """
+    merge into totals t using (
+        select f.tenant, date_trunc('month', f.day)::date as month, any_value(c.email) as email,
+               count(*) as jobs, sum(f.units) as units, sum(f.amount / 1e6) as dollars
+        from fact_usage f join read_csv('data/contacts.csv') c using (tenant)
+        where f.day = $day
+        group by all
+    ) d on t.tenant = d.tenant and t.month = d.month
+    when matched then update set jobs = t.jobs + d.jobs, units = t.units + d.units,
+        dollars = t.dollars + d.dollars, updated = now()::timestamp
+    when not matched then insert values (d.tenant, d.month, d.email, d.jobs, d.units, d.dollars, now()::timestamp)"""
+
+
+def update(db, day=None):
+    """Add one day to the totals. Only reads that day, so it's fast however old the warehouse is."""
+    db.execute(SCHEMA)
+    db.execute(ADD, {"day": str(day or date.today() - timedelta(days=1))})
+
+
+if __name__ == "__main__":
+    update(duckdb.connect("warehouse.duckdb"), sys.argv[1] if len(sys.argv) > 1 else None)
~~~

## Step 1: Apply it

Work in Git, so your finished module stays on `main` and your fixes show up separately from the author's code. Commit what you have first:

<!-- run: git init -q -b main && git add -A && git -c user.name=Learner -c user.email=learner@example.com commit -qm "Part 01 finished" -->

~~~bash
git add -A && git commit -m "Part 01 finished"
~~~

Save the diff above as `pr-21.patch` at the top of your lab (the code block's copy button keeps the spaces a patch needs), then check that it applies before applying it:

<!-- run: git switch -q -c pr-21 && git apply pr-21.patch && rm pr-21.patch -->

~~~bash
git switch -c pr-21
git apply --check pr-21.patch && git apply pr-21.patch && rm pr-21.patch
git status --short
~~~

~~~text
Switched to a new branch 'pr-21'
 M airflow/dags/usage_daily.py
?? tests/test_totals.py
?? usage/totals.py
~~~

Run the test that the author ran:

<!-- run: uv run pytest -q tests/test_totals.py -->

~~~bash
uv run pytest -q tests/test_totals.py
~~~
~~~text
bash: -c: line 2: syntax error near unexpected token `}'
bash: -c: line 2: `} > /dev/null 2>&1'
~~~

Green. Commit it as the author's work, so `git diff` shows your fixes separately later:

~~~bash
git add -A && git commit -m "Running totals for the customers' page (PR #21)"
~~~

## Step 2: Review it

Read the description, then every line of the diff. Questions that help here:

- What happens if this task runs twice for the same day? Who could make that happen, without any human?
- Which rows does the query read, and which facts will never be among them?
- What day is "yesterday" when Airflow catches up on a week?
- What's the grain of each table in the join?
- What does the test compare, and with whom?

For each problem, find the shortest command that shows it. This is a good start. It fills a warehouse and defines two helpers:

~~~bash
try() { uv run python -c "import duckdb; from usage.totals import update; db = duckdb.connect('warehouse.duckdb')
$1"; }
show() { uv run duckdb warehouse.duckdb -c "select t.tenant, t.jobs, t.units, f.jobs as true_jobs, f.units as true_units from totals t
  join (select tenant, count(*) as jobs, sum(units) as units from fact_usage group by tenant) f using (tenant) where tenant in ('birch', 'delta') order by tenant"; }
fresh() { uv run duckdb warehouse.duckdb -c "drop table if exists totals"; }
fresh; try 'for day in range(1, 16): update(db, f"2026-11-{day:02}")'; show
~~~

Write your findings into `REVIEW.md` at the top of your lab, in the format that [How to review a change](../../../review-labs/README.md) shows.

## Step 3: Run the gate on the pull request

~~~bash
bash "$blueprint/3-tracks/data-infrastructure/01-a-pipeline-that-people-rely-on/gate/review-lab.sh" "$PWD"
~~~

~~~text
== the pull request, with events from seed 7
PASS  REVIEW.md: 7 findings (6 blocking, 1 nit), each with a location and a reproduction
FAIL  one run gives the totals of all days, whatever today's date is
      a run today, for events of November: 0 rows, 3 expected
FAIL  running it again changes nothing
      after one run: 0 rows, 3 expected
FAIL  a late job is counted, whatever its day
      after late jobs: 0 rows, 3 expected
FAIL  a customer with three addresses pays once, and one with none isn't lost
      with three addresses for one customer and none for another: 0 rows, 3 expected
FAIL  money is a whole number, and the same as in the facts
      totals has no column amount, in micros. It has tenant, month, email, jobs, units, dollars, updated
PASS  test_totals.py passes on your totals
FAIL  test_totals.py passes on totals that are right
      FAILED tests/test_totals.py::test_the_totals_match_the_facts - _duckdb.BinderException: Binder Error: Refer...
      !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! stopping after 1 failures !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!
      1 failed in 1.58s
FAIL  test_totals.py notices three broken versions
      not caught:
      nothing useful: it fails on right totals too
~~~

Did it find something that you didn't? Go back and reproduce it yourself before you fix anything.

## Step 4: Fix it

Now you may read [the gate's page](gate/review-lab.md). It lists what has to stay the same: the command, `update(db, day=None)`, and a table or view `totals` with `tenant`, `month`, `email`, `jobs`, `units` and `amount` in micros.

Before you repair the `MERGE`, ask whether you need it. How long does it take to add up *all* of `fact_usage`? Measure it. How long would it take with a hundred times as many rows?

Fix the test too. It has to fail for each problem that you found.

~~~text
== the pull request, with events from seed 7
PASS  REVIEW.md: 7 findings (6 blocking, 1 nit), each with a location and a reproduction
PASS  one run gives the totals of all days, whatever today's date is
PASS  running it again changes nothing
PASS  a late job is counted, whatever its day
PASS  a customer with three addresses pays once, and one with none isn't lost
PASS  money is a whole number, and the same as in the facts
PASS  test_totals.py passes on your totals
PASS  test_totals.py passes on totals that are right
PASS  test_totals.py notices three broken versions
~~~

## Step 5: Compare

Open this when your gate passes.

<details><summary>A worked review</summary>

**Review of #21.** The table is a good idea, and a page shouldn't read raw events. But the totals drift away from the facts in four different ways, and none of them can be seen in the table itself. Request changes.

#### 1. [blocking] usage/totals.py:22 Every rerun adds the day again

`jobs = t.jobs + d.jobs` isn't safe to repeat. Airflow repeats tasks by design: after a timeout, after a crash, and when somebody clears a run.

Reproduce: run one day a second time.

```bash
try 'update(db, "2026-11-03")'; show
```
~~~text
┌─────────┬───────┬────────┬───────────┬────────────┐
│ tenant  │ jobs  │ units  │ true_jobs │ true_units │
│ varchar │ int64 │ int64  │   int64   │   int128   │
├─────────┼───────┼────────┼───────────┼────────────┤
│ birch   │  5263 │ 269923 │      4929 │     253731 │
│ delta   │  3405 │ 173528 │      3160 │     161780 │
└─────────┴───────┴────────┴───────────┴────────────┘
~~~

Fix: replace, don't add. Delete the rows and fold the facts again, in one transaction.

#### 2. [blocking] usage/totals.py:19 Late jobs are never counted

The task reads yesterday only. In lesson 05, one event in a hundred came later than that. `build` puts them on their own day, and nobody will ever ask for that day again. So the totals are always a little too low, and the gap grows.

Reproduce: fill the totals day by day, each day only with what had arrived by then.

```bash
uv run python - <<'PY'
import duckdb
from usage.totals import update
db = duckdb.connect("warehouse.duckdb")
db.execute("create temp table fact_usage as select f.*, e.sent from main.fact_usage f join events e on e.job = f.job and e.type = 'finished'")
db.execute("create temp table everything as from temp.fact_usage")
for day in range(1, 16):
    db.execute(f"create or replace temp table fact_usage as from everything where sent < date '2026-11-{day:02}' + 1")
    db.execute("drop table if exists main.totals") if day == 1 else None
    update(db, f"2026-11-{day:02}")
print("customer, jobs in the totals, jobs in the facts")
print(*db.execute("select t.tenant, any_value(t.jobs), count(*) from totals t join everything using (tenant) where tenant in ('birch', 'delta') group by all order by 1").fetchall(), sep="\n")
PY
```
~~~text
customer, jobs in the totals, jobs in the facts
('birch', 4890, 4929)
('delta', 3131, 3160)
~~~

Fix: the same as for finding 1. If all facts are folded again, nothing can be missed.

#### 3. [blocking] usage/totals.py:30 "Yesterday" is the wrong day

`date.today() - timedelta(days=1)` asks the clock, and the DAG doesn't pass a day. When Airflow catches up on a week, all seven runs add the same day, today's yesterday, and it adds it seven times. The other days are missing.

Reproduce: what a run does without an argument, for events of November.

```bash
fresh; uv run python -m usage.totals; uv run duckdb warehouse.duckdb -c "select count(*) as rows_in_totals from totals"
```
~~~text
┌────────────────┐
│ rows_in_totals │
│     int64      │
├────────────────┤
│              0 │
└────────────────┘
~~~

Fix: a task gets its date from the scheduler (`{{ ds }}`), or, better, it doesn't need one.

#### 4. [blocking] usage/totals.py:18 Customers with two addresses pay twice

`contacts` has one row for each *address*. The join pairs each job with each address of its customer, before the sum. `any_value` hides that, because it makes the result look like one row for each customer. A customer without any address disappears from the page altogether.

Reproduce: `acme` has two addresses, and `birch` has one.

```bash
fresh; try 'update(db, "2026-11-03")'; uv run duckdb warehouse.duckdb -c "select t.tenant, t.jobs, count(*) as true_jobs from totals t join fact_usage f using (tenant) where f.day = '2026-11-03' and tenant in ('acme', 'birch') group by all order by tenant"
```
~~~text
┌─────────┬───────┬───────────┐
│ tenant  │ jobs  │ true_jobs │
│ varchar │ int64 │   int64   │
├─────────┼───────┼───────────┤
│ acme    │  1110 │       555 │
│ birch   │   334 │       334 │
└─────────┴───────┴───────────┘
~~~

Fix: one address for each customer first, then a `LEFT JOIN`.

#### 5. [blocking] tests/test_totals.py:15 The test looks at the one customer that's right

It compares `birch`, runs each day exactly once, after all events have arrived, and gives every customer exactly one address. Each of the four problems above is excluded by the way in which the test is set up.

Reproduce: compare all customers, with the real list of addresses.

```bash
sed -e "s/ where tenant = 'birch'//g" -e 's/ group by tenant/ group by tenant order by tenant/' -e 's/from totals"/from totals order by tenant"/' -e 's/^    Path("data.contacts.csv").*/    Path("data\/contacts.csv").write_text("tenant,email\\nacme,a@acme.example\\nacme,b@acme.example\\nbirch,x@birch.example\\n")/' tests/test_totals.py > tests/test_try.py
uv run pytest -q tests/test_try.py 2>&1 | grep -E '^E  ' | head -3; rm tests/test_try.py
```
~~~text
E       AssertionError: assert [('acme', 416..., 7219, 0.85)] == [('acme', 208...9, 0.31), ...]
E
E         At index 0 diff: ('acme', 416, 21470, 2.58) != ('acme', 208, 10735, 1.29)
~~~

Fix: compare every customer, run a day twice, bring late events, and use a customer with two addresses.

#### 6. [blocking] usage/totals.py:17 Dollars in floating point

`sum(f.amount / 1e6)` adds up fractions that a `DOUBLE` can't hold exactly. The page and the invoice will disagree in the last cent for some customer, one day, and nobody will be able to say which is right. The order of the additions can change the result, too.

Reproduce: the same jobs, added up in two orders.

```bash
uv run duckdb warehouse.duckdb -c "select sum(amount / 1e6 order by amount) = sum(amount / 1e6 order by amount desc) as same_dollars, sum(amount order by amount) = sum(amount order by amount desc) as same_micros from fact_usage"
```
~~~text
┌──────────────┬─────────────┐
│ same_dollars │ same_micros │
│   boolean    │   boolean   │
├──────────────┼─────────────┤
│ false        │ true        │
└──────────────┴─────────────┘
~~~

Fix: keep micros in an integer, and divide when the page is drawn.

#### 7. [nit] usage/totals.py:23 `updated` makes every run different

`now()` changes at each run, even if nothing else does. So you can't compare two versions of the table with a fingerprint.

Reproduce: the same run twice, from nothing. The first number covers all columns, and the second leaves out `updated`.

```bash
for run in 1 2; do
  fresh; try 'update(db, "2026-11-03")'
  uv run duckdb -csv -noheader warehouse.duckdb -c "select bit_xor(hash(t)), bit_xor(hash(tenant, jobs, units)) from totals t"
done
```
~~~text
1609350459873258741,4667026623980371392
1609350459873258741,4667026623980371392
~~~

Fix: leave it out, or keep the time of the last run in a table of its own.

**And a question:** is the table needed? This is the whole fold, for two weeks of data:

```bash
uv run duckdb warehouse.duckdb -c ".timer on" -c "select tenant, count(*), sum(units), sum(amount) from fact_usage group by tenant order by tenant limit 1" | tail -1
```
~~~text
Run Time (s): real 0.007 user 0.002746 sys 0.007969
~~~

With a hundred times as many rows it's still a fraction of a second. A view would have none of these problems.

</details>

## What you practised

- Asking "what if this runs twice?" of every write.
- Finding the rows that a filter will never see.
- Saying the grain of each table before trusting a join.
- Noticing that a test is set up so that it can't fail.
- Asking whether the clever part is needed at all.

Next: back to [the module](README.md) and its [gate](gate/README.md), or on to the [exercises](exercises.md).
