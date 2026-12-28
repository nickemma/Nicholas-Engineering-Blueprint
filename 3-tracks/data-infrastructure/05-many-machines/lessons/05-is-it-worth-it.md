# 05 Is it worth it?

## The problem

You have an engine that runs on one machine, and one that runs on many. The second one can do more, so it's better? It costs more machines, more code, more ways to fail, and a network. Many teams run a cluster for data that would fit on a laptop. Others have waited for hours, for years, because one machine was all they had.

So before you say "we need a cluster", you have to measure. And you have to measure against something good.

## The mental model

- **The baseline is one machine that does its best.** "Eight workers are six times as fast as one worker" says how well a cluster *scales*. It doesn't say whether anybody needs it. For that, compare it with the best program on one machine.
- **COST** is a name for that: the *configuration that outperforms a single thread*. How many machines does it take until the cluster is faster than one good thread? For some famous systems, the answer was several hundred, or "never".
- **Moving is what costs.** A thread that hands a batch to another one passes a pointer. A worker packs it, writes it, sends it, reads it and unpacks it.
- **What many machines really give you** is more of what one machine has too little of: memory, disks, and above all *network cards*. If the data is in a bucket, one machine reads maybe 5 GB a second. A hundred machines read 500.
- **And they go on when one dies.** For a job of ten hours, that alone can be worth it.

## The pattern

First make one machine fast. Then ask which of its limits you hit: time, memory, or the way to the data. Take more machines when you can name that limit.

## Build it

### Step 1. A fair race

The same questions to everybody, and the same files. DuckDB reads the Parquet copies that you made in [the engine's last lesson](../../03-a-query-engine/lessons/09-more-data-than-memory.md):

<!-- file: py/worth.py -->
~~~python
"""One machine or many? The same questions to the engine, to a cluster of 1 to 8 workers, and to DuckDB. The best of three counts."""
import subprocess
import time

import duckdb

QUESTIONS = {
    "filter and add": "SELECT count(*), sum(units) FROM events WHERE kind = 'sort' AND units > 100",
    "two small joins": "SELECT t.country, sum(e.units * p.price) FROM events e JOIN tenants t ON e.tenant = t.tenant JOIN prices p ON e.kind = p.kind GROUP BY t.country ORDER BY 1",
    "many groups": "SELECT job, count(*), sum(units) AS u FROM events GROUP BY job ORDER BY u DESC, job LIMIT 3",
    "a large join": "SELECT count(*), max(f.happened - s.happened) FROM events s JOIN events f ON s.job = f.job WHERE s.type = 'submitted' AND f.type = 'finished'",
}
WORKERS = [1, 2, 4, 8]

db = duckdb.connect()
for name in ("events", "tenants", "prices"):
    db.sql(f"CREATE VIEW {name} AS FROM 'data/{name}.parquet'")


def best(work):
    times = []
    for _ in range(3):
        start = time.perf_counter()
        work()
        times.append(time.perf_counter() - start)
    return min(times) * 1000


def run(program, question, *options):
    return subprocess.run([f"target/release/{program}", "data/shop", question, *options], check=True, capture_output=True, text=True).stdout


print(f"{'ms':16} {'1 thread':>8} {'8':>6} | {'1 worker':>8} {'2':>6} {'4':>6} {'8':>6} | {'DuckDB':>6} | {'MB moved':>8}")
for name, question in QUESTIONS.items():
    engine = [best(lambda: run("engine", question, f"--threads={n}")) for n in (1, 8)]
    cluster = [best(lambda: run("cluster", question, f"--local={n}")) for n in WORKERS]
    duck = best(lambda: db.sql(question).fetchall())
    moved = sum(float(line.split()[-1]) for line in run("cluster", question, "--local=8", "--analyze").splitlines()[1:]) / 1000
    print(f"{name:16} {engine[0]:8.0f} {engine[1]:6.0f} | {cluster[0]:8.0f} " + " ".join(f"{ms:6.0f}" for ms in cluster[1:]) + f" | {duck:6.0f} | {moved:8.1f}")
~~~

<!-- run: cargo build -q --release && ls data/events.parquet && uv run -q python py/worth.py -->

~~~bash
cargo build -q --release
ls data/events.parquet
uv run -q python py/worth.py
~~~

~~~text
$ cargo build -q --release
$ ls data/events.parquet
data/events.parquet
$ uv run -q python py/worth.py
ms               1 thread      8 | 1 worker      2      4      8 | DuckDB | MB moved
filter and add        369    129 |      429    277    196    178 |     23 |      0.0
two small joins      1972    592 |     1937   1183    848    717 |     61 |      0.0
many groups          4067    917 |     5883   2890   1504   1162 |    216 |     10.8
a large join         1373    713 |     3123   1490   1009    905 |    264 |     27.2
~~~

Read it slowly. It isn't what we hoped for when we began this module:

- **The cluster never wins against the engine on one machine.** Eight workers aren't faster than eight threads, in any of the four questions. For the large join, they need 0.91 seconds, and the threads 0.71.
- **The COST is 2 for most questions, and 4 for one.** Two workers beat one thread for the filter, the small joins and the many groups. The large join takes 1.49 seconds with two workers, which is still no better than one thread, so it needs four.
- **DuckDB beats all of them**, by 3 to 12 times against the cluster with eight workers. It has had ten years of work on every one of these loops.

So has it been useless? No. You now know what Spark does, and what it can't do for you. But if somebody at work wants a cluster for ten million rows, you have a table to show.

### Step 2. The network that isn't there

All of this ran over `127.0.0.1`, where a byte costs almost nothing. The last column says how much had to move. So you can calculate what a real network would add. At 10 Gbit a second, 1.25 GB arrive in a second, and at 1 Gbit, 125 MB.

The large join moved 27 MB. That's 0.02 seconds more at 10 Gbit, and 0.2 at 1 Gbit. So the network isn't our problem. It's the packing and unpacking, as you saw in lesson 02 with a single worker. Many real systems have the same problem, and people are often surprised by it.

Now calculate the other direction, for a table of 10 TB in a bucket. A machine with a network card of 50 Gbit reads it in 27 minutes, no matter how fast its engine is. Twenty such machines need 80 seconds. *That* is what clusters are for. Our 50 MB on a local disk will never show it.

### Step 3. The real one (optional)

[Apache Spark](https://spark.apache.org/) is the engine that most companies use for this. It needs Java (ours is version 21), and a download of about 460 MB. You can also skip this step and read our numbers.

<!-- file: py/spark.py -->
~~~python
"""The same questions to Apache Spark, with eight threads. The best of five counts, because Java needs a few runs to get fast."""
import time

from pyspark.sql import SparkSession

QUESTIONS = {
    "filter and add": "SELECT count(*), sum(units) FROM events WHERE kind = 'sort' AND units > 100",
    "two small joins": "SELECT t.country, sum(e.units * p.price) FROM events e JOIN tenants t ON e.tenant = t.tenant JOIN prices p ON e.kind = p.kind GROUP BY t.country ORDER BY 1",
    "many groups": "SELECT job, count(*), sum(units) AS u FROM events GROUP BY job ORDER BY u DESC, job LIMIT 3",
    "a large join": "SELECT count(*), max(f.happened - s.happened) FROM events s JOIN events f ON s.job = f.job WHERE s.type = 'submitted' AND f.type = 'finished'",
}

start = time.perf_counter()
settings = {"spark.sql.shuffle.partitions": 8, "spark.ui.enabled": "false", "spark.ui.showConsoleProgress": "false", "spark.log.level": "ERROR"}
spark = SparkSession.builder.master("local[8]").config(map=settings).getOrCreate()
for name in ("events", "tenants", "prices"):
    spark.read.parquet(f"data/{name}.parquet").createOrReplaceTempView(name)
print(f"{'ms':16} {'first':>6} {'best':>6}\n{'to start':16} {(time.perf_counter() - start) * 1000:6.0f}")
for name, question in QUESTIONS.items():
    times = []
    for _ in range(5):
        start = time.perf_counter()
        spark.sql(question).collect()
        times.append((time.perf_counter() - start) * 1000)
    print(f"{name:16} {times[0]:6.0f} {min(times):6.0f}")
spark.sql(QUESTIONS["many groups"]).explain()
~~~

~~~bash
SPARK_LOCAL_IP=127.0.0.1 uv run --no-project --python 3.12 --with pyspark==4.3.0 python py/spark.py
~~~

~~~text
$ SPARK_LOCAL_IP=127.0.0.1 uv run --no-project --python 3.12 --with pyspark==4.3.0 python py/spark.py
WARNING: Using incubator modules: jdk.incubator.vector
Using Spark's default log4j profile: org/apache/spark/log4j2-defaults.properties
Setting default log level to "WARN".
To adjust logging level use sc.setLogLevel(newLevel). For SparkR, use setLogLevel(newLevel).
26/12/28 13:25:13 WARN NativeCodeLoader: Unable to load native-hadoop library for your platform... using builtin-java classes where applicable
Setting Spark log level to "ERROR".
ms                first   best
to start           9947
filter and add     2912    384
two small joins    2725   1221
many groups        3193   1166
a large join       4455   1699
== Physical Plan ==
AdaptiveSparkPlan isFinalPlan=false
+- TakeOrderedAndProject(limit=3, orderBy=[u#241L DESC NULLS LAST,job#0L ASC NULLS FIRST], output=[job#0L,count(1)#244L,u#241L])
   +- HashAggregate(keys=[job#0L], functions=[count(1), sum(units#5L)])
      +- Exchange hashpartitioning(job#0L, 8), ENSURE_REQUIREMENTS, [plan_id=3151]
         +- HashAggregate(keys=[job#0L], functions=[partial_count(1), partial_sum(units#5L)])
            +- FileScan parquet [job#0L,units#5L] Batched: true, DataFilters: [], Format: Parquet, Location: InMemoryFileIndex(1 paths)[file:/home/ada/table-lab/data/events.parquet], PartitionFilters: [], PushedFilters: [], ReadSchema: struct<job:bigint,units:bigint>
~~~

Compare the "best" column with the last two of our race:

- **Spark isn't faster than your cluster here.** For the many groups, both need 1.2 seconds. For the other three questions, Spark takes about twice as long. DuckDB is 5 to 20 times as fast as Spark.
- **Most of the wait is before the work.** It needs 10 seconds to start, and the first answers take 3 to 4.5 seconds each. Java begins slowly, and compiles the busy parts of a program while it runs. In a job of an hour, nobody notices. For a question of half a second, it's nearly everything.
- **It isn't quite the same race.** Spark reads the Parquet copies, like DuckDB, and your cluster reads its own files. Its eight threads share one process here, so nothing goes over a network. And it can do far more than our 850 lines: hundreds of functions, dozens of sources, and joins in several ways.

Now read its plan from the bottom to the top. You've built all of it:

| Spark says | You called it |
|---|---|
| `HashAggregate` with `partial_count`, `partial_sum` | the `Group by` in stage 0: each worker counts what it has |
| `Exchange hashpartitioning(job, 8)` | `-> 8 parts by events.job`: the shuffle, and the end of a stage |
| `HashAggregate` with `count`, `sum` | the `Group by` in stage 1, which adds the parts up |
| `TakeOrderedAndProject(limit=3)` | the sort and the limit, first in each part and then all together |

When a Spark job at work is slow, look for the word `Exchange` first. That's where rows move.

## Break it

Every benchmark can be won. You only have to choose the loser. Our first engine from [module 03](../../03-a-query-engine/README.md) is still there, with `--rows`:

<!-- run: question="SELECT count(*), sum(units) FROM events WHERE kind = 'sort' AND units > 100" && /usr/bin/time -f "one machine: %e s" target/release/engine data/shop "$question" --rows --as-written > /dev/null && /usr/bin/time -f "our new cluster: %e s" target/release/cluster data/shop "$question" --local=8 > /dev/null && /usr/bin/time -f "one machine that does its best: %e s" target/release/engine data/shop "$question" > /dev/null -->

~~~bash
question="SELECT count(*), sum(units) FROM events WHERE kind = 'sort' AND units > 100"
/usr/bin/time -f "one machine: %e s" target/release/engine data/shop "$question" --rows --as-written > /dev/null
/usr/bin/time -f "our new cluster: %e s" target/release/cluster data/shop "$question" --local=8 > /dev/null
/usr/bin/time -f "one machine that does its best: %e s" target/release/engine data/shop "$question" > /dev/null
~~~

~~~text
$ question="SELECT count(*), sum(units) FROM events WHERE kind = 'sort' AND units > 100"
$ /usr/bin/time -f "one machine: %e s" target/release/engine data/shop "$question" --rows --as-written > /dev/null
one machine: 2.79 s
$ /usr/bin/time -f "our new cluster: %e s" target/release/cluster data/shop "$question" --local=8 > /dev/null
our new cluster: 0.19 s
$ /usr/bin/time -f "one machine that does its best: %e s" target/release/engine data/shop "$question" > /dev/null
one machine that does its best: 0.14 s
~~~

The first two lines are true, and they'd look good on a slide. A cluster that's 15 times as fast! When you read something like that, ask first: than what?

## Check it

Three teams ask you for a cluster. What do you tell them? Write down your answer, with a number in it, before you open ours.

1. "Our nightly report reads 40 GB of Parquet and takes three hours, in pandas."
2. "We join 30 TB of events with 5 TB of sessions every hour."
3. "Our table has 200 GB. Each question reads one day of it, and it should take less than a second."

<details><summary>What we'd say</summary>

1. No. 40 GB are read in a minute by one machine with a good engine. Three hours are the fault of the program. Try DuckDB or Polars first.
2. Yes. 35 TB in an hour are 10 GB a second, all the time, only to read them. No network card does that well, and the join needs terabytes of memory or disk. But ask whether all 30 TB are new each hour. If not, then only join what's new.
3. No. One day of 200 GB is probably less than a gigabyte. Partitions, sorting and statistics solve that, like in [Tables on object storage](../../04-tables-on-object-storage/README.md), and not machines.

</details>

**Explain it:** What does COST measure, and why isn't "eight times as fast with eight workers" enough? What does a worker have to do with a batch that a thread doesn't? Which limit of one machine did our data never touch? For which job is survival more important than speed?

**Read.** Frank McSherry, Michael Isard and Derek Murray, [*Scalability! But at what COST?*](https://www.usenix.org/system/files/conference/hotos15/hotos15-paper-mcsherry.pdf) (2015). It's six pages, and it's fun. Then look at your last three benchmarks again.

Your cluster has one weakness left: it waits for the slowest worker. That's the job in the [gate](../gate/README.md). After it, [the capstone](../../06-a-small-data-platform/README.md) puts everything together that you've built in this track.
