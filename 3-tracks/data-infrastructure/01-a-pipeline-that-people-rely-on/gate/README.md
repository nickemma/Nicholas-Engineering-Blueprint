# Gate · A pipeline that people rely on

From your lab directory, after [lesson 09](../lessons/09-trust-the-numbers.md), run:

~~~bash
bash "$blueprint/3-tracks/data-infrastructure/01-a-pipeline-that-people-rely-on/gate/run.sh" "$PWD"
~~~

`$blueprint` is your clone of the Blueprint. The gate works on a copy of your code in a temporary directory, with events and prices of its own. It doesn't need Kafka or Airflow, and takes about a minute.

The first line of its output names the seed. To repeat a run, set it: `GATE_SEED=7 bash ...`.

| Check | Passing result |
|---|---|
| The collector | After twelve kills at three points, the files hold every record once and in order. A missing file is noticed |
| The bill | Random events, in order and shuffled, in random pieces, with copies: every job once, at the price of its day, compared with a bill in plain Python. Some jobs end at midnight sharp. A kill leaves the old numbers |
| Invoices | An invoice never changes. The adjustments add up to the late jobs. A changed rule is shown first, and published in one step |
| The audit | Five kinds of bad day are held back, and the old numbers stay. One bad line in a good day doesn't stop it |
| dbt | Three small steps give the same bill as Python and as a full refresh |
| Planted bugs | Eight copies with one bug each are caught, from a file written under its real name to a filter that only takes newer days |

It checks results, so you may change how things work inside. The names of the files, the options and the tables have to stay.
