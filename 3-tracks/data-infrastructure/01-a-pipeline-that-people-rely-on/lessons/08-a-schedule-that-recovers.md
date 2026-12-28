# 08 A schedule that recovers

## The problem

Four commands, every night, in the right order. `cron` can do that, until the first night on which one of them fails. Then the next one runs anyway, on data that isn't there. Nobody notices until Thursday, and then somebody has to work out which nights are missing and run each of them again, in order.

A **scheduler** remembers. It knows which run belongs to which day, what each task did, and what's still to do. In this lesson you'll run Airflow, look into its database, and kill it in the middle of a night.

## The mental model

- A **DAG** is a set of tasks and the arrows between them: *directed*, so an arrow has a direction, and *acyclic*, so nothing waits for itself.
- Each **run** has a **logical date**: the day it's *for*. A rerun on Friday of Monday's run still says Monday. Tasks get it as `ds`. So a task must never ask the clock what day it is.
- **Catch-up:** if the scheduler was off for three days, there are three runs missing, and it starts them all.
- **All of the state is in a database.** The scheduler reads which tasks are due, starts them, and writes down what became of them. You can kill it, and the next one goes on from the same rows. You know this idea from the core's reconciler: compare what should be with what is, and close the gap.
- A retry runs the *same* task again. So **a scheduler can only be as reliable as your tasks are safe to repeat.** It gives you "at least once", and nothing more.

## The pattern

Put no logic into the DAG. It calls programs that you can also run by hand, gives them a date, and knows what follows what.

## Build it

### Step 1. A place of its own

Airflow has hundreds of dependencies, and they shouldn't meet yours. Create `airflow/pyproject.toml`:

<!-- file: airflow/pyproject.toml -->
~~~toml
[project]
name = "usage-airflow"
version = "0.1.0"
requires-python = ">=3.14,<3.15"
dependencies = ["apache-airflow==3.4.1"]

[tool.uv]
package = false
~~~

<!-- file: airflow/env.sh -->
~~~sh
# Run "source airflow/env.sh" from the lab's directory. Airflow reads its settings from here.
export USAGE_LAB=$PWD AIRFLOW_HOME=$PWD/airflow/home PATH=$PWD/airflow/.venv/bin:$PATH
export AIRFLOW__CORE__DAGS_FOLDER=$PWD/airflow/dags AIRFLOW__CORE__LOAD_EXAMPLES=False
export AIRFLOW__CORE__DAGS_ARE_PAUSED_AT_CREATION=False
# A task that has been silent for longer than this counts as dead. The default is 300 seconds.
export AIRFLOW__SCHEDULER__TASK_INSTANCE_HEARTBEAT_TIMEOUT=20
export AIRFLOW__SCHEDULER__TASK_INSTANCE_HEARTBEAT_TIMEOUT_DETECTION_INTERVAL=5
export AIRFLOW__SCHEDULER__ORPHANED_TASKS_CHECK_INTERVAL=10
~~~

<!-- append: .gitignore -->
~~~text
/airflow/home/
/airflow/*.log
~~~

<!-- run: uv sync -q --project airflow && source airflow/env.sh && airflow version 2> /dev/null -->

~~~bash
uv sync -q --project airflow
source airflow/env.sh && airflow version 2> /dev/null
~~~

~~~text
$ uv sync -q --project airflow
$ source airflow/env.sh && airflow version 2> /dev/null
3.4.1
~~~

### Step 2. The check as a program

A scheduler sees only one thing of a task: whether it exits with 0. So the check needs an exit status. Create `usage/check.py`:

<!-- file: usage/check.py -->
~~~python
"""Run sql/check_tables.sql. Exits with 1 if it finds anything."""
import sys

import duckdb


def main():
    db = duckdb.connect("warehouse.duckdb", read_only=True)
    found = [(what, wrong) for what, wrong in db.execute(open("sql/check_tables.sql").read()).fetchall() if wrong]
    for what, wrong in found:
        print(f"{wrong} {what}")
    sys.exit(bool(found))


if __name__ == "__main__":
    main()
~~~

### Step 3. The DAG

Create `airflow/dags/usage_daily.py`:

<!-- file: airflow/dags/usage_daily.py -->
~~~python
"""Every night at midnight: collect what arrived, rebuild the days it touches, check the result."""
from datetime import datetime, timedelta

from airflow.providers.standard.operators.bash import BashOperator
from airflow.sdk import dag

LAB = 'cd "$USAGE_LAB" && uv run python -m '


@dag(schedule="@daily", start_date=datetime(2026, 11, 2), end_date=datetime(2026, 11, 9), catchup=True,
     max_active_runs=1, default_args={"retries": 2, "retry_delay": timedelta(seconds=3)})
def usage_daily():
    # Plays the outside world: what was sent on the day before this run.
    arrive = BashOperator(task_id="arrive", bash_command=LAB + "usage.produce {{ macros.ds_add(ds, -1) }} {{ ds }}")
    collect = BashOperator(task_id="collect", bash_command=LAB + "usage.collect")
    # On 5 November the first attempt dies halfway, as if the machine had lost power.
    build = BashOperator(task_id="build", append_env=True, bash_command=LAB + "usage.build",
                         env={"FAULT": "{{ 'deleted' if ds == '2026-11-05' and ti.try_number == 1 else '' }}"})
    check = BashOperator(task_id="check", bash_command=LAB + "usage.check")
    arrive >> collect >> build >> check


usage_daily()
~~~

- **`start_date`** lies in the past, and `catchup` is on. So the moment Airflow sees this file, eight runs are missing.
- **`max_active_runs=1`**: DuckDB lets one process write at a time. Two nights at once would fight over the file.
- **`arrive`** exists only because our world is a file. Your real DAG begins with `collect`.
- **`retries`** are for faults that go away by themselves. They don't help against a bug: it fails three times instead of once.

### Step 4. Start it, and kill it

This little program waits until a number of runs are done, and then, if you like, until a certain task is running. It doesn't ask Airflow. It looks into Airflow's database, which is a SQLite file here. Create `airflow/wait.py`:

<!-- file: airflow/wait.py -->
~~~python
"""Wait until N daily runs have succeeded, and then, if asked, until a task is running.

usage: python airflow/wait.py N [TASK]
"""
import sqlite3
import sys
import time

wanted, task, runs, running = int(sys.argv[1]), sys.argv[2] if len(sys.argv) > 2 else None, [], []
for _ in range(3000):
    try:
        with sqlite3.connect("file:airflow/home/airflow.db?mode=ro", uri=True) as db:
            runs = [state for (state,) in db.execute("select state from dag_run")]
            running = [name for (name,) in db.execute("select task_id from task_instance where state = 'running'")]
    except sqlite3.OperationalError:  # not there yet
        pass
    if "failed" in runs or runs.count("success") >= wanted and (not task or task in running):
        break
    time.sleep(0.1)
print(f"{runs.count('success')} runs succeeded, {runs.count('failed')} failed, running now: {', '.join(running) or 'nothing'}")
sys.exit("failed" in runs or runs.count("success") < wanted)
~~~

And this one shows the attempts of each task. A failed attempt keeps its row, and the next one gets a new row:

<!-- file: airflow/attempts.py -->
~~~python
"""One line for each run, with every attempt of every task."""
import sqlite3

db = sqlite3.connect("file:airflow/home/airflow.db?mode=ro", uri=True)
for day, attempts in db.execute("""
        select substr(r.logical_date, 1, 10),
               group_concat(t.task_id || ' ' || t.try_number || ' ' || coalesce(t.state, '-'), ', ' order by t.start_date is null, t.start_date)
        from task_instance t join dag_run r on r.dag_id = t.dag_id and r.run_id = t.run_id
        group by 1 order by 1"""):
    print(f"{day}  {attempts}")
~~~

Empty the lab, and start Airflow. `standalone` runs its four parts together: the scheduler, a process that reads the DAG files, a web server, and one that waits for outside events. It takes about 1.3 GB of memory. `setsid` puts them all into one process group, so that one `kill` reaches them all:

~~~bash
rm -rf lake warehouse.duckdb airflow/home
uv run python -m usage.produce 2026-11-01
source airflow/env.sh
setsid airflow standalone > airflow/first.log 2>&1 &
uv run python airflow/wait.py 3 collect
kill -KILL -- -$!
uv run python airflow/attempts.py
~~~

~~~text
$ rm -rf lake warehouse.duckdb airflow/home
$ uv run python -m usage.produce 2026-11-01
0 records sent to FileLog
$ source airflow/env.sh
$ setsid airflow standalone > airflow/first.log 2>&1 &
$ uv run python airflow/wait.py 3 collect
3 runs succeeded, 0 failed, running now: collect
$ kill -KILL -- -$!
$ uv run python airflow/attempts.py
2026-11-02  arrive 1 success, collect 1 success, build 1 success, check 1 success
2026-11-03  arrive 1 success, collect 1 success, build 1 success, check 1 success
2026-11-04  arrive 1 success, collect 1 success, build 1 success, check 1 success
2026-11-05  arrive 1 success, collect 1 running, build 0 -, check 0 -
bash: line 20: 3179550 Killed                  setsid airflow standalone > airflow/first.log 2>&1
~~~

<!-- run: rm -rf lake warehouse.duckdb airflow/home && uv run python -m usage.produce 2026-11-01 && source airflow/env.sh && { setsid airflow standalone > airflow/first.log 2>&1 & } && uv run python airflow/wait.py 3 collect; kill -KILL -- -$! -->

You start with an empty log, because day by day `arrive` fills it. Three nights ran, one after the other, and then everything died in the fourth. Look at that line: the task that was running still says `running`. Nobody was left to write anything else.

Start it again, and do nothing. (Open `http://localhost:8080` while it works, if you like. The password is in `airflow/home/simple_auth_manager_passwords.json.generated`.)

~~~bash
source airflow/env.sh
setsid airflow standalone > airflow/second.log 2>&1 &
uv run python airflow/wait.py 8
kill -TERM -- -$!
uv run python airflow/attempts.py
~~~

~~~text
$ source airflow/env.sh
$ setsid airflow standalone > airflow/second.log 2>&1 &
$ uv run python airflow/wait.py 8
8 runs succeeded, 0 failed, running now: nothing
$ kill -TERM -- -$!
$ uv run python airflow/attempts.py
2026-11-02  arrive 1 success, collect 1 success, build 1 success, check 1 success
2026-11-03  arrive 1 success, collect 1 success, build 1 success, check 1 success
2026-11-04  arrive 1 success, collect 1 success, build 1 success, check 1 success
2026-11-05  arrive 1 success, collect 1 failed, collect 2 success, build 1 failed, build 2 success, check 1 success
2026-11-06  arrive 1 success, collect 1 success, build 1 success, check 1 success
2026-11-07  arrive 1 success, collect 1 success, build 1 success, check 1 success
2026-11-08  arrive 1 success, collect 1 success, build 1 success, check 1 success
2026-11-09  arrive 1 success, collect 1 success, build 1 success, check 1 success
~~~

<!-- run: source airflow/env.sh && { setsid airflow standalone > airflow/second.log 2>&1 & } && uv run python airflow/wait.py 8 && r=0 || r=1; kill -TERM -- -$!; sleep 3; exit $r -->

Read the line of the 5th. The attempt that the kill interrupted is `failed` now: the new scheduler found a task that had been silent for 20 seconds, and gave it another try. Later, the first `build` died on purpose, and the second did the work. No other day needed anything.

### Step 5. Was it right?

The scheduler says that all is well. It only knows exit codes. Compare the result with a bill that no scheduler touched:

<!-- run: uv run duckdb -csv -noheader warehouse.duckdb -c "select count(*), sum(amount), bit_xor(hash(f)) from fact_usage f" && mv warehouse.duckdb airflow/home/ && rm -rf lake && uv run python -m usage.produce 2026-11-09 > /dev/null && uv run python -m usage.collect > /dev/null && uv run python -m usage.build && uv run duckdb -csv -noheader warehouse.duckdb -c "select count(*), sum(amount), bit_xor(hash(f)) from fact_usage f" -->

~~~bash
uv run duckdb -csv -noheader warehouse.duckdb -c "select count(*), sum(amount), bit_xor(hash(f)) from fact_usage f"
mv warehouse.duckdb airflow/home/ && rm -rf lake
uv run python -m usage.produce 2026-11-09 > /dev/null && uv run python -m usage.collect > /dev/null && uv run python -m usage.build
uv run duckdb -csv -noheader warehouse.duckdb -c "select count(*), sum(amount), bit_xor(hash(f)) from fact_usage f"
~~~

~~~text
$ uv run duckdb -csv -noheader warehouse.duckdb -c "select count(*), sum(amount), bit_xor(hash(f)) from fact_usage f"
15260,86496960,3296751962522882056
$ mv warehouse.duckdb airflow/home/ && rm -rf lake
$ uv run python -m usage.produce 2026-11-09 > /dev/null && uv run python -m usage.collect > /dev/null && uv run python -m usage.build
12 new files, rebuilt 8 days: 11-01 11-02 11-03 11-04 11-05 11-06 11-07 11-08
$ uv run duckdb -csv -noheader warehouse.duckdb -c "select count(*), sum(amount), bit_xor(hash(f)) from fact_usage f"
15260,86496960,3296751962522882056
~~~

Eight nights with two deaths, and one run with none: the same rows. That isn't Airflow's merit. It repeated tasks that could be repeated.

## Break it

Ask for a rerun of one task that *isn't* safe to repeat. `arrive` is one: a second run sends the same events again.

<!-- run: wc -l < data/log/0.log && uv run python -m usage.produce 2026-11-04 2026-11-05 && uv run python -m usage.produce 2026-11-04 2026-11-05 && wc -l < data/log/0.log && uv run python -m usage.collect && uv run python -m usage.build && uv run duckdb -csv -noheader warehouse.duckdb -c "select count(*), sum(amount), bit_xor(hash(f)) from fact_usage f" -->

~~~bash
wc -l < data/log/0.log
uv run python -m usage.produce 2026-11-04 2026-11-05 && uv run python -m usage.produce 2026-11-04 2026-11-05
wc -l < data/log/0.log
uv run python -m usage.collect && uv run python -m usage.build
uv run duckdb -csv -noheader warehouse.duckdb -c "select count(*), sum(amount), bit_xor(hash(f)) from fact_usage f"
~~~

~~~text
$ wc -l < data/log/0.log
15771
$ uv run python -m usage.produce 2026-11-04 2026-11-05 && uv run python -m usage.produce 2026-11-04 2026-11-05
6065 records sent to FileLog
6065 records sent to FileLog
$ wc -l < data/log/0.log
19639
$ uv run python -m usage.collect && uv run python -m usage.build
12130 new records
3 new files, rebuilt 0 days:
$ uv run duckdb -csv -noheader warehouse.duckdb -c "select count(*), sum(amount), bit_xor(hash(f)) from fact_usage f"
15260,86496960,3296751962522882056
~~~

The log now has these events three times, and the bill hasn't changed, because `build` knows every event's id. In a pipeline that simply *adds* what arrives, each retry would have been an invoice for work that never took place.

There's a worse case. Airflow starts each command in a session of its own. When you killed Airflow's group, the command that was running at that moment went on alone, with nobody to report to. If it takes longer than the timeout, the second attempt starts **while the first is still running**. So ask of each task: what if two of them run at once?

- `build` needs DuckDB's lock. The second one fails, and is tried again.
- `collect` has a hole. Both write to the same `unfinished.tmp`, and one may rename it while the other is in the middle of writing.

Let the kernel decide who goes first. In `usage/collect.py`, take a lock on a file before anything else. If the process dies, the kernel lets go of it:

<!-- edit: usage/collect.py -->
~~~python
if __name__ == "__main__":
    print(collect(open_log(), size=int(sys.argv[1]) if len(sys.argv) > 1 else 5_000), "new records")
~~~
~~~python
if __name__ == "__main__":
    RAW.mkdir(parents=True, exist_ok=True)
    with open(RAW / "lock", "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)  # one collector at a time
        print(collect(open_log(), size=int(sys.argv[1]) if len(sys.argv) > 1 else 5_000), "new records")
~~~

<!-- edit: usage/collect.py -->
~~~python
import os
import signal
~~~
~~~python
import fcntl
import os
import signal
~~~

<!-- append: tests/test_collect.py -->
~~~python
def test_four_collectors_at_once(lab):
    folder, log, _ = lab
    env = {k: v for k, v in os.environ.items() if k != "USAGE_KAFKA"} | {"PYTHONPATH": os.getcwd()}
    four = [subprocess.Popen([sys.executable, "-m", "usage.collect", str(size)], cwd=folder, env=env) for size in (3, 4, 5, 6)]
    assert [run.wait() for run in four] == [0, 0, 0, 0]
    for partition in range(PARTITIONS):
        assert saved(folder, partition) == log.lines(partition)
~~~

<!-- run: uv run pytest -q -->

~~~bash
uv run pytest -q
~~~

~~~text
$ uv run pytest -q
..............                                                                                         [100%]
14 passed in 7.51s
~~~

Take the `flock` line out, and run the test a few times.

## Check it

The tables are consistent, and no task of any night is missing:

<!-- run: uv run python -m usage.check && echo "tables ok" && uv run python -c "import sqlite3; print(sqlite3.connect('airflow/home/airflow.db').execute('select count(distinct run_id || task_id) from task_instance where state = \'success\'').fetchone()[0], 'tasks succeeded')" -->

~~~bash
uv run python -m usage.check && echo "tables ok"
uv run python -c "import sqlite3; print(sqlite3.connect('airflow/home/airflow.db').execute('select count(distinct run_id || task_id) from task_instance where state = \'success\'').fetchone()[0], 'tasks succeeded')"
~~~

~~~text
$ uv run python -m usage.check && echo "tables ok"
tables ok
$ uv run python -c "import sqlite3; print(sqlite3.connect('airflow/home/airflow.db').execute('select count(distinct run_id || task_id) from task_instance where state = \'success\'').fetchone()[0], 'tasks succeeded')"
32 tasks succeeded
~~~

**Explain it:** What's a logical date, and why must a task not use the clock? Where does Airflow keep what it knows, and what does that make possible? What did the new scheduler do with the task that said `running`? Why is a short heartbeat timeout dangerous? What does "at least once" ask of your tasks?

**Read.** Airflow's [Best Practices](https://airflow.apache.org/docs/apache-airflow/stable/best-practices.html), the sections "Creating a task" and "Top level Python Code". What does the first one say about `INSERT`? Then have a look at `airflow dags --help` and `airflow tasks --help`: which command makes one task of one day run again?

The schedule survives a crash now, and the tables are consistent. But suppose that the events themselves are nonsense: consistent, on time, and wrong. That's the last lesson.
