# Review lab: faster left joins

> Module: A query engine · Time: ~5 h · Builds on: lessons 05, 06 and 07 · **Required:** the module isn't done until this lab's gate passes

<!-- continue: . -->

## The situation

People ask your engine questions with a mouse now. The program that they click in writes the SQL, and it always writes `LEFT JOIN`, even where a plain join would do. Those questions are slow, because lesson 07 may not touch the sides of a left join. A teammate has found out why, and opened a pull request with two new rules.

The rules are short, the comments sound right, and the new test passes. The module's gate would find something, but a teammate's change usually comes without a gate that somebody else has written for it.

Your job is to decide whether it can merge. You'll work in this order, and the order matters:

1. Apply the pull request to your own code and check that its test passes.
2. **Review it.** Read the diff, run it, reproduce every problem you suspect, and write `REVIEW.md`.
3. Run the lab's gate on it. Compare what it found with what you found.
4. Fix the code until the gate passes.
5. Compare your review with a worked one.

Read [How to review a change](../../../review-labs/README.md) first, if you haven't yet. It explains blocking findings versus nits, why each finding needs a reproduction, and the format the gate checks.

**Don't read the lab's gate, its code or [its page](gate/review-lab.md), before you've written your review.** Each check is named after the problem it looks for, so reading them first gives the answers away.

## The pull request

> **#34 Faster left joins**
>
> Two rules in `rules.rs`:
>
> - If `WHERE` has a condition about the right side, a `LEFT JOIN` becomes a `JOIN`. A row without a partner has only `NULL` there, and wouldn't pass anyway. Then the condition can move into the scan, and the smaller side goes into the hash table.
> - Every left row of a left join gives at least one row. So with `LIMIT 10`, only 10 left rows are needed.
>
> The dashboard's question for customers with failed jobs takes 0.2 s now. Before, it took 4.4 s:
>
> ~~~sql
> SELECT t.tenant, count(*) FROM tenants t LEFT JOIN events e ON t.tenant = e.tenant
> WHERE e.type = 'failed' GROUP BY t.tenant
> ~~~
>
> **Testing:** `engine/tests/left_join.rs` compares the answers with and without the rules. I also ran 6,000 random questions against DuckDB: `py/compare.py 100 --as-written`, all the same.

The diff, against the lab that lessons 00–09 leave you with. You've changed some of these files for the module's gate since then, and that's fine: it only touches `rules.rs`.

<!-- file: pr-34.patch -->
~~~diff
diff --git a/engine/src/rules.rs b/engine/src/rules.rs
--- a/engine/src/rules.rs
+++ b/engine/src/rules.rs
@@ -5,7 +5,7 @@ use crate::plan::{By, Call, Expr, Plan};
 use crate::sql::{join_and, pair, split_and};
 
 pub fn optimize(plan: Plan, catalog: &Catalog) -> Plan {
-    let plan = reorder(push(plan, vec![]), catalog);
+    let plan = reorder(push(limit_left(plan), vec![]), catalog);
     let all = vec![true; plan.fields().len()];
     prune(plan, &all).0
 }
@@ -40,8 +40,10 @@ pub fn push(plan: Plan, mut conditions: Vec<Expr>) -> Plan {
             let below = below.into_iter().map(|c| c.columns(&|i| keys[i].clone())).collect();
             above(Plan::Group { input: Box::new(push(*input, below)), keys, calls }, rest)
         }
-        Plan::Join { left, right, mut on, outer } => {
+        Plan::Join { left, right, mut on, mut outer } => {
             let split = left.fields().len();
+            // A left row without a partner has only unknown values on the right, and such a row doesn't pass a condition.
+            outer &= conditions.iter().all(|c| c.uses_only(&|i| i < split));
             let (mut to_left, mut to_right, mut rest) = (vec![], vec![], vec![]);
             for condition in conditions {
                 if condition.uses_only(&|i| i < split) {
@@ -61,6 +63,27 @@ pub fn push(plan: Plan, mut conditions: Vec<Expr>) -> Plan {
     }
 }
 
+/// Every left row of a left join gives at least one row. So LIMIT 10 needs only 10 left rows.
+fn limit_left(plan: Plan) -> Plan {
+    match plan {
+        Plan::Limit { input, rows } => Plan::Limit { input: Box::new(enough(*input, rows)), rows },
+        Plan::Project { input, exprs, names } => Plan::Project { input: Box::new(limit_left(*input)), exprs, names },
+        other => other,
+    }
+}
+
+fn enough(plan: Plan, rows: usize) -> Plan {
+    match plan {
+        Plan::Project { input, exprs, names } => Plan::Project { input: Box::new(enough(*input, rows)), exprs, names },
+        Plan::Sort { input, by } => Plan::Sort { input: Box::new(enough(*input, rows)), by },
+        Plan::Join { left, right, on, outer: true } => {
+            let left = Plan::Limit { input: Box::new(enough(*left, rows)), rows };
+            Plan::Join { left: Box::new(left), right, on, outer: true }
+        }
+        other => other,
+    }
+}
+
 /// Drops columns that nobody needs. Also tells where each old column is now.
 pub fn prune(plan: Plan, wanted: &[bool]) -> (Plan, Vec<usize>) {
     match plan {
diff --git a/engine/tests/left_join.rs b/engine/tests/left_join.rs
new file mode 100644
--- /dev/null
+++ b/engine/tests/left_join.rs
@@ -0,0 +1,28 @@
+//! Left joins give the same answers with the rules and without them.
+use std::process::Command;
+
+fn ask(directory: &str, question: &str, options: &[&str]) -> String {
+    let out = Command::new(env!("CARGO_BIN_EXE_engine")).args([directory, question]).args(options).output().unwrap();
+    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
+    let text = String::from_utf8(out.stdout).unwrap();
+    let mut lines: Vec<&str> = text.lines().collect();
+    lines.sort(); // threads print in any order
+    lines.join("\n")
+}
+
+#[test]
+fn the_rules_change_no_answer() {
+    let directory = std::env::temp_dir().join(format!("left-join-{}", std::process::id()));
+    std::fs::create_dir_all(&directory).unwrap();
+    let directory = directory.to_str().unwrap();
+    assert!(Command::new(env!("CARGO_BIN_EXE_tables")).args([directory, "random", "1"]).status().unwrap().success());
+    for question in [
+        "SELECT a.id, b.id FROM t0 a LEFT JOIN t1 b ON a.n = b.n",
+        "SELECT a.id, b.id FROM t0 a LEFT JOIN t1 b ON a.n = b.n WHERE b.s = 'a'",
+        "SELECT a.id, b.id FROM t0 a LEFT JOIN t1 b ON a.n = b.n WHERE b.n > 0 AND a.id < 100",
+        "SELECT count(*) FROM t0 a LEFT JOIN t1 b ON a.n = b.n WHERE b.x < 1.0",
+    ] {
+        assert_eq!(ask(directory, question, &[]), ask(directory, question, &["--as-written"]), "{question}");
+    }
+    std::fs::remove_dir_all(directory).unwrap();
+}
~~~

## Step 1: Apply it

Work in Git, so your finished module stays on `main` and your fixes show up separately from the author's code. Commit what you have first:

<!-- run: git init -q -b main && git add -A && git -c user.name=Learner -c user.email=learner@example.com commit -qm "Part 03 finished" -->

~~~bash
git add -A && git commit -m "Part 03 finished"
~~~

Save the diff above as `pr-34.patch` at the top of your lab (the code block's copy button keeps the spaces a patch needs), then check that it applies before applying it:

<!-- run: git switch -q -c pr-34 && git apply pr-34.patch && rm pr-34.patch -->

~~~bash
git switch -c pr-34
git apply --check pr-34.patch && git apply pr-34.patch && rm pr-34.patch
git status --short
~~~

~~~text
Switched to a new branch 'pr-34'
 M engine/src/rules.rs
?? engine/tests/
~~~

Run the test that the author ran:

<!-- run: cargo test -q --release --test left_join -->

~~~bash
cargo test -q --release --test left_join
~~~
~~~text
bash: -c: line 2: syntax error near unexpected token `}'
bash: -c: line 2: `} > /dev/null 2>&1'
~~~

Green. Commit it as the author's work, so `git diff` shows your fixes separately later:

~~~bash
git add -A && git commit -m "Faster left joins (PR #34)"
~~~

## Step 2: Review it

Read the description, then every line of the diff. Questions that help here:

- "A row without a partner wouldn't pass anyway." For which conditions is that true? Which conditions do people write to *find* such rows?
- What does `c.uses_only(...)` really say about a condition like `a.id < 20 OR b.n > 1`?
- `LIMIT` says how many rows. What says *which*?
- The test compares an engine with itself. When would both sides be wrong in the same way?
- What does `--as-written` switch off?

For each problem, find the shortest command that shows it. This is a good start. It makes small tables, and defines a helper that asks twice, with the rules and without them:

~~~bash
try() { for how in "" --as-written; do echo "== ${how:-with the rules}"; target/release/engine data/tiny "$1" $how; done; }
cargo build -q --release
~~~

~~~bash
try "SELECT count(*), sum(e.units) FROM tenants t LEFT JOIN events e ON t.tenant = e.tenant WHERE e.type = 'failed'"
~~~
~~~text
== with the rules
count(*)	sum(e.units)
421	NULL
== --as-written
count(*)	sum(e.units)
421	NULL
~~~

Write your findings into `REVIEW.md` at the top of your lab, in the format that [How to review a change](../../../review-labs/README.md) shows.

## Step 3: Run the gate on the pull request

~~~bash
bash "$blueprint/3-tracks/data-infrastructure/03-a-query-engine/gate/review-lab.sh" "$PWD"
~~~

~~~text
== the pull request, with tables from seed 7
PASS  REVIEW.md: 6 findings (5 blocking, 1 nit), each with a location and a reproduction
FAIL  IS NULL finds the rows without a partner
      SELECT a.id, b.id FROM t0 a LEFT JOIN t1 b ON a.n = b.n WHERE b.id IS NULL
      your engine: 0 rows,
      DuckDB:      9 rows, 20|NULL, 201|NULL, 202|NULL, 204|NULL
FAIL  a condition that a row without a partner can pass keeps the left join
      SELECT a.id, b.id FROM t0 a LEFT JOIN t1 b ON a.n = b.n WHERE b.n > 1 OR a.s = 'a'
      your engine: 79 rows, 0|116, 0|4, 1|11, 1|113
      DuckDB:      80 rows, 0|116, 0|4, 1|11, 1|113
FAIL  ORDER BY ... LIMIT gives the first rows of the answer
      SELECT a.id FROM t0 a LEFT JOIN t1 b ON a.n = b.n ORDER BY b.id DESC, a.id LIMIT 1
      your engine: 1 rows, 100
      DuckDB:      1 rows, 8
FAIL  LIMIT gives as many rows as it should
      SELECT a.id, b.id FROM t0 a LEFT JOIN t1 b ON a.n = b.n WHERE b.id IS NULL LIMIT 1
      your engine: 0 rows
      DuckDB:      1 rows
PASS  a condition that no row without a partner passes makes it a plain join
PASS  left_join.rs passes on your engine
FAIL  left_join.rs notices three broken engines
      not caught:
      a plain join in spite of IS NULL
      a plain join in spite of an OR about the left side
      a LIMIT that comes before the ORDER BY
~~~

Did it find something that you didn't? Go back and reproduce it yourself before you fix anything.

## Step 4: Fix it

Now you may read [the gate's page](gate/review-lab.md). It lists what has to stay the same.

The first rule is worth keeping. Many questions become many times as fast with it. So don't ask "does this condition mention the right side?" but "can it be true if everything on the right side is unknown?" Lesson 02 has the table for that. Write the function so that it says "maybe" whenever it isn't sure. What does it cost if it says "maybe" too often? And what if it says "never" too often?

For the second rule, find out first what it's worth, with a question of your own and `--analyze`. Then decide: drop it, or find the case in which it's both right and useful.

Fix the test too. It has to fail for each problem that you found.

~~~text
== the pull request, with tables from seed 7
PASS  REVIEW.md: 6 findings (5 blocking, 1 nit), each with a location and a reproduction
PASS  IS NULL finds the rows without a partner
PASS  a condition that a row without a partner can pass keeps the left join
PASS  ORDER BY ... LIMIT gives the first rows of the answer
PASS  LIMIT gives as many rows as it should
PASS  a condition that no row without a partner passes makes it a plain join
PASS  left_join.rs passes on your engine
PASS  left_join.rs notices three broken engines
~~~

## Step 5: Compare

Open this when your gate passes.

<details><summary>A worked review</summary>

**Review of #34.** The first rule is a good find, and big databases have it too. But it asks the wrong question of a condition, and so the most common use of a left join, finding what's *missing*, gives an empty answer. The second one cuts before it sorts. Neither the test nor the random questions could notice. Request changes.

#### 1. [blocking] engine/src/rules.rs:46 `IS NULL` never finds anything

The rule says that a row without a partner can't pass a condition about the right side. `e.job IS NULL` is a condition about the right side, and those rows are the only ones that pass it.

Reproduce: how many customers didn't have a job that failed?

```bash
try "SELECT count(*) FROM tenants t LEFT JOIN events e ON t.tenant = e.tenant AND e.type = 'failed' WHERE e.job IS NULL"
```
~~~text
== with the rules
count(*)
0
== --as-written
count(*)
53
~~~

Fix: only turn it into a plain join if the condition certainly isn't true when all columns of the right side are unknown.

#### 2. [blocking] engine/src/rules.rs:46 So does `OR`

`uses_only` is false as soon as *one* column comes from the right. With `OR`, a row without a partner can pass because of the left half.

Reproduce: large customers, and those with a failed job.

```bash
try "SELECT count(*) FROM tenants t LEFT JOIN events e ON t.tenant = e.tenant AND e.type = 'failed' WHERE t.seats > 30 OR e.units > 100"
```
~~~text
== with the rules
count(*)
24
== --as-written
count(*)
32
~~~

Fix: the same function. For `OR`, both halves must be impossible. For `AND`, one is enough.

#### 3. [blocking] engine/src/rules.rs:78 The first ten of ten, not the first ten of all

`enough` walks through `Sort`. So the engine takes ten left rows, whichever come first, and sorts those.

Reproduce: the three jobs with the highest number.

```bash
try "SELECT e.job, t.country FROM events e LEFT JOIN tenants t ON e.tenant = t.tenant ORDER BY e.job DESC LIMIT 3"
```
~~~text
== with the rules
job	country
0	US
0	US
0	US
== --as-written
job	country
9999	US
9999	US
9999	US
~~~

Fix: stop at `Sort`. Or, if the order is only about columns of the left side, put the sort *and* the limit below the join, and leave both above it as well.

#### 4. [blocking] engine/tests/left_join.rs:21 The test only asks what works

All four questions have conditions that a row without a partner can't pass, and none has a `LIMIT`. So the test shows that the rule is right where it's right.

Reproduce: add one question to the list.

```bash
cp engine/tests/left_join.rs /tmp/left_join.rs
sed -i 's/WHERE b.x < 1.0/WHERE b.id IS NULL/' engine/tests/left_join.rs
cargo test -q --release --test left_join 2>&1 | grep -A1 'left_join.rs:' | cut -c1-120
cp /tmp/left_join.rs engine/tests/left_join.rs
```
~~~text
thread 'the_rules_change_no_answer' (1849230) panicked at engine/tests/left_join.rs:25:9:
assertion `left == right` failed: SELECT count(*) FROM t0 a LEFT JOIN t1 b ON a.n = b.n WHERE b.id IS NULL
~~~

Fix: `IS NULL`, `OR`, `NOT`, and `ORDER BY ... LIMIT` by columns of both sides.

#### 5. [blocking] engine/src/rules.rs:8 The random questions didn't run the new code

`--as-written` switches all rules off. The 6,000 questions were answered by the old engine, and prove nothing about this change.

Reproduce: run them without it.

```bash
uv run -q python py/compare.py 100 | cut -c1-150
```
~~~text
SEED=0
SELECT DISTINCT (a.x + (b.id - b.id)), ((a.id - a.n) - (-3 * b.n)), a.s FROM t0 a LEFT JOIN t2 b ON a.id % 5 = b.n WHERE ((b.x + (b.n + (b.id + a.id))
ours   0 rows: []
DuckDB 6 rows: [['NULL', 'NULL', ''], ['NULL', 'NULL', 'NULL'], ['NULL', 'NULL', 'a'], ['NULL', 'NULL', 'ab'], ['NULL', 'NULL', 'b']]
~~~

Fix: write the right command into the description, and run it.

#### 6. [nit] engine/src/rules.rs:67 The second rule has nothing to win

Without `ORDER BY`, the engine stops by itself after ten rows.

Reproduce: the same question, with the rule and without.

```bash
for how in "" --as-written; do target/release/engine data/shop "SELECT e.job, t.country FROM events e LEFT JOIN tenants t ON e.tenant = t.tenant LIMIT 10" --analyze $how | tail -3; done
```
~~~text
        10         10        0        Limit 10
  10000000       4096        4          Scan events [job, tenant]
       200        200        0        Scan tenants [tenant, country]
  10000000       4096        1      Left join on e.tenant = t.tenant
  10000000       4096       12        Scan events [job, tenant, kind, type, happened, units]
       200        200        0        Scan tenants [tenant, country, seats]
~~~

A rule that saves nothing can still be wrong one day. Drop it, or make it the useful one from finding 3.

**What's good:** the first rule solves a real problem, and it's in the right place: before the conditions move down, so that they can follow. Comparing with `--as-written` in a test is a good idea too, and it stays in the fixed version.

</details>

## What you practised

- Asking of a condition what it says about rows that aren't there.
- Checking that a test runs the new code at all.
- Looking for the step that changes *which* rows come, and not only how many.
- Measuring whether a rule is worth its risk.
- Replacing a guess ("it mentions the right side") by a function that says "maybe" when it doesn't know.

Next: back to [the module](README.md) and its [gate](gate/README.md), or on to the [exercises](exercises.md).
