# 03 What it costs

## The problem

It works, and it keeps its promise. Now somebody asks the two questions that are asked about every platform. What does it cost to keep? And would something much simpler have done the same?

You need numbers for the first one, and honesty for the second.

## The mental model

- **It grows on its own.** Each night adds versions and small files, and each accident leaves orphans. Without a cleaner, a year of nights is 3,000 files for a table that needs two.
- **You pay in three currencies:** bytes that lie there, requests, and the time of the people who look after it. The third is the largest, and it's never on the bill.
- **Compare with the simplest thing that keeps the same promise.** Not with nothing, and not with the worst. Here that's one DuckDB file, copied to a bucket once a night.
- **Say from where on it's worth it.** "For us, today, no. When we have ten writers, or a table that doesn't fit on a machine, yes" is a good end for a design document.

## The pattern

Measure what you've built against the simplest thing that would do. Write down where the line is, and what would push you over it.

## Build it

### Step 1. Clean up

<!-- file: pipeline/usage/tidy.py -->
~~~python
"""Few large files instead of many small ones, and no versions that nobody needs.

usage: python -m usage.tidy [VERSIONS_TO_KEEP] [AGE_OF_ORPHANS_IN_SECONDS]
"""
import sys

from usage.lake import lake
from usage.ship import TABLES

keep, age = (sys.argv[1:] + ["10", "86400"][len(sys.argv) - 1:])[:2]
for table in TABLES:
    # Sorted by day, because that's how people ask, and how ship replaces.
    print(table, lake("compact", table, "1000000", "--sort=day").strip().split(": ", 1)[1], "|",
          lake("expire", table, keep).strip(), "with old versions |", lake("clean", table, age).strip(), "that nobody knew")
~~~

<!-- run: cd pipeline && size() { du -sk lake/tables | cut -f1; } && echo "$(size) kB, $(find lake/tables -type f | wc -l) objects" && ../target/release/lake lake/tables sql "SELECT count(*), sum(amount) FROM usage" && uv run -q python -m usage.tidy 3 0 && echo "$(size) kB, $(find lake/tables -type f | wc -l) objects" && ../target/release/lake lake/tables sql "SELECT count(*), sum(amount) FROM usage" && uv run -q python -m usage.health --now 2026-11-15 && echo "still kept" -->

~~~bash
cd pipeline
size() { du -sk lake/tables | cut -f1; }
echo "$(size) kB, $(find lake/tables -type f | wc -l) objects"
../target/release/lake lake/tables sql "SELECT count(*), sum(amount) FROM usage"
uv run -q python -m usage.tidy 3 0
echo "$(size) kB, $(find lake/tables -type f | wc -l) objects"
../target/release/lake lake/tables sql "SELECT count(*), sum(amount) FROM usage"
uv run -q python -m usage.health --now 2026-11-15 && echo "still kept"
~~~

~~~text
$ cd pipeline
$ size() { du -sk lake/tables | cut -f1; }
$ echo "$(size) kB, $(find lake/tables -type f | wc -l) objects"
9488 kB, 218 objects
$ ../target/release/lake lake/tables sql "SELECT count(*), sum(amount) FROM usage"
count(*)	sum(amount)
26788	162893300
42 requests to plan, 12 to answer, 84 kB
$ uv run -q python -m usage.tidy 3 0
events compact 12 files to 1, 83655 rows | 46 objects deleted with old versions | 0 objects deleted that nobody knew
usage compact 12 files to 1, 26788 rows | 46 objects deleted with old versions | 0 objects deleted that nobody knew
days compact 12 files to 1, 14 rows | 43 objects deleted with old versions | 0 objects deleted that nobody knew
$ echo "$(size) kB, $(find lake/tables -type f | wc -l) objects"
4932 kB, 92 objects
$ ../target/release/lake lake/tables sql "SELECT count(*), sum(amount) FROM usage"
count(*)	sum(amount)
26788	162893300
10 requests to plan, 1 to answer, 54 kB
$ uv run -q python -m usage.health --now 2026-11-15 && echo "still kept"
still kept
~~~

From 218 objects to 92, and half the bytes. The question for the bill needs one request now, and it was 12. (To plan it, 10 instead of 42.)

Why are there still 92, if one file for each table would do? Because the last three versions stay, and two of them still need the twelve old files. After the next two nights, they go as well.

(The `0` says that orphans may be deleted however young they are. That's only right because nobody else is writing at the moment. In a real night, leave it at a day, as in [Deletes and old versions](../../04-tables-on-object-storage/lessons/05-deletes-and-old-versions.md).)

### Step 2. A large question from far away

The bill is tiny. So put the 10 million events of module 03 into the lake as well, and ask from 30 milliseconds away, which is a normal distance to a bucket:

<!-- run: rm -rf data/platform && target/release/lake data/platform create events job:int tenant:text kind:text type:text happened:int units:int > /dev/null && target/release/lake data/platform append events data/shop/events.col && export LAG=30 && for question in "SELECT count(*), sum(units) FROM events WHERE kind = 'sort' AND units > 100" "SELECT tenant, count(*), sum(units) FROM events GROUP BY tenant ORDER BY 3 DESC LIMIT 1" "SELECT count(*) FROM events WHERE job = 1234567"; do echo "$question" | cut -c1-80; for count in 1 4 8; do /usr/bin/time -f "  $count workers: %e s" target/release/cluster --lake data/platform "$question" --local=$count > /dev/null; done; /usr/bin/time -f "  one machine, 8 threads: %e s" target/release/lake data/platform sql "$question" --threads=8 2>&1 > /dev/null | sed 's/^\([0-9]\)/  \1/'; done && unset LAG -->

~~~bash
rm -rf data/platform
target/release/lake data/platform create events job:int tenant:text kind:text type:text happened:int units:int > /dev/null
target/release/lake data/platform append events data/shop/events.col
export LAG=30
for question in "SELECT count(*), sum(units) FROM events WHERE kind = 'sort' AND units > 100" "SELECT tenant, count(*), sum(units) FROM events GROUP BY tenant ORDER BY 3 DESC LIMIT 1" "SELECT count(*) FROM events WHERE job = 1234567"; do
  echo "$question" | cut -c1-80
  for count in 1 4 8; do /usr/bin/time -f "  $count workers: %e s" target/release/cluster --lake data/platform "$question" --local=$count > /dev/null; done
  /usr/bin/time -f "  one machine, 8 threads: %e s" target/release/lake data/platform sql "$question" --threads=8 2>&1 > /dev/null | sed 's/^\([0-9]\)/  \1/'
done
unset LAG
~~~

~~~text
$ rm -rf data/platform
$ target/release/lake data/platform create events job:int tenant:text kind:text type:text happened:int units:int > /dev/null
$ target/release/lake data/platform append events data/shop/events.col
version 2: append 1 files, 10000000 rows
$ export LAG=30
$ for question in "SELECT count(*), sum(units) FROM events WHERE kind = 'sort' AND units > 100" "SELECT tenant, count(*), sum(units) FROM events GROUP BY tenant ORDER BY 3 DESC LIMIT 1" "SELECT count(*) FROM events WHERE job = 1234567"; do
  echo "$question" | cut -c1-80
  for count in 1 4 8; do /usr/bin/time -f "  $count workers: %e s" target/release/cluster --lake data/platform "$question" --local=$count > /dev/null; done
  /usr/bin/time -f "  one machine, 8 threads: %e s" target/release/lake data/platform sql "$question" --threads=8 2>&1 > /dev/null | sed 's/^\([0-9]\)/  \1/'
done
SELECT count(*), sum(units) FROM events WHERE kind = 'sort' AND units > 100
  1 workers: 6.77 s
  4 workers: 1.83 s
  8 workers: 1.06 s
  4 requests to plan, 200 to answer, 6528 kB
  one machine, 8 threads: 0.99 s
SELECT tenant, count(*), sum(units) FROM events GROUP BY tenant ORDER BY 3 DESC
  1 workers: 6.88 s
  4 workers: 1.89 s
  8 workers: 1.11 s
  4 requests to plan, 200 to answer, 9728 kB
  one machine, 8 threads: 1.01 s
SELECT count(*) FROM events WHERE job = 1234567
  1 workers: 0.20 s
  4 workers: 0.20 s
  8 workers: 0.21 s
  4 requests to plan, 1 to answer, 82 kB
  one machine, 8 threads: 0.16 s
$ unset LAG
~~~

- **From far away, workers do help.** One worker needs 6.8 seconds, and eight need 1.1. Most of the time goes into 200 requests that take 30 milliseconds each, and eight workers wait for eight of them at once.
- **But so do threads.** One machine with eight threads waits for eight requests at once, too, and it's just as fast. What helps is asking at the same time, and not having many machines. That changes only when the network card is full, or the processor.
- **The third question needs a single request,** and nobody can speed that up. The footers in the manifests had already said that 99 of the 100 row groups can't have this job. Reading less wins against reading faster.

### Step 3. The simplest thing that would do

One file, written by the build that you've had since module 01, and copied as a whole:

<!-- run: cd pipeline && time uv run -q python -c "import duckdb; duckdb.connect('warehouse.duckdb', read_only=True).execute(\"copy fact_usage to 'tmp-usage.parquet'; copy events to 'tmp-events.parquet'\")" && ls -l tmp-*.parquet warehouse.duckdb | awk '{ print $5, $9 }' && time uv run -q python -c "import duckdb; print(duckdb.sql(\"select count(*), sum(amount) from 'tmp-usage.parquet'\").fetchall())" && rm tmp-*.parquet && cat ../lake/src/*.rs ../cluster/src/*.rs ../engine/src/*.rs ../colfile/src/*.rs usage/ship.py usage/lake.py | wc -l -->

~~~bash
cd pipeline
time uv run -q python -c "import duckdb; duckdb.connect('warehouse.duckdb', read_only=True).execute(\"copy fact_usage to 'tmp-usage.parquet'; copy events to 'tmp-events.parquet'\")"
ls -l tmp-*.parquet warehouse.duckdb | awk '{ print $5, $9 }'
time uv run -q python -c "import duckdb; print(duckdb.sql(\"select count(*), sum(amount) from 'tmp-usage.parquet'\").fetchall())"
rm tmp-*.parquet
cat ../lake/src/*.rs ../cluster/src/*.rs ../engine/src/*.rs ../colfile/src/*.rs usage/ship.py usage/lake.py | wc -l
~~~

~~~text
$ cd pipeline
$ time uv run -q python -c "import duckdb; duckdb.connect('warehouse.duckdb', read_only=True).execute(\"copy fact_usage to 'tmp-usage.parquet'; copy events to 'tmp-events.parquet'\")"

real	0m0.231s
user	0m0.154s
sys	0m0.084s
$ ls -l tmp-*.parquet warehouse.duckdb | awk '{ print $5, $9 }'
1927337 tmp-events.parquet
191734 tmp-usage.parquet
6041600 warehouse.duckdb
$ time uv run -q python -c "import duckdb; print(duckdb.sql(\"select count(*), sum(amount) from 'tmp-usage.parquet'\").fetchall())"
[(26788, 162893300)]

real	0m0.179s
user	0m0.127s
sys	0m0.058s
$ rm tmp-*.parquet
$ cat ../lake/src/*.rs ../cluster/src/*.rs ../engine/src/*.rs ../colfile/src/*.rs usage/ship.py usage/lake.py | wc -l
5288
~~~

A quarter of a second for the whole bill, in two files of 2 MB together. And you've written more than 5,000 lines to replace that.

So for this company, today, the answer is clear: **take the two files.** Everybody can read Parquet. What they can't do is this: replace one day while others read, take writes from ten programs at once, show last Tuesday's version, or grow to a size where one copy each night takes the whole night. If you need one of these, take Iceberg and an engine that others have tested for years, and not ours. You'll understand every line of their documentation, and most of their bugs.

That was the point. You didn't build this to use it. You built it so that you can decide.

## Break it

Your design document says, somewhere, why this platform is better. Try to break *that*. Give it to a colleague, or to an AI, with this task: "Argue that two Parquet files in a bucket and one cron job would be enough. Use the numbers in the document." Then answer. For each point, either find a number that speaks against it, or admit it in the document. A design that has never been attacked isn't finished.

## Check it

Go back to `DESIGN.md`, and fill in **What changed**:

- What did you expect to be difficult, and wasn't? What was it the other way round?
- Which of your answers from lesson 00 were wrong? Don't correct them. Write the new answer under the old one.
- When is this platform worth it? Give a number of writers, a size, or a promise.
- What's the first thing that would break with a hundred times as many events? The build, the shipping, the lake or the workers? How do you know?

Then go to the [gate](../gate/README.md). One job is still open there, the last question of lesson 00: a customer who wants to be forgotten.

**Explain it:** What grows if nobody cleans up, and which of it slows down questions? Why do many workers help more when the bucket is far away? Which promise could two Parquet files not keep? What costs the most in a platform like this?

**Read.** Jordan Tigani, [*Big Data is Dead*](https://motherduck.com/blog/big-data-is-dead/) (2023). He helped to build one of the largest systems for large data. Which of his points does your table from [Is it worth it?](../../05-many-machines/lessons/05-is-it-worth-it.md) confirm, and where would you disagree?
