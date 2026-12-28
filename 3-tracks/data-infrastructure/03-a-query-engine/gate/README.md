# Gate · A query engine

First, one job that no lesson has shown you: **teach the engine `count(DISTINCT x)`.** How many different customers had a failed job each day? It's among the questions that people ask most, and so far your engine refuses it. It must work

- in the simple engine and in the fast one,
- beside other functions, and more than once in a `SELECT`,
- on many threads, where two of them may have seen the same value,
- when memory runs out.

`NULL` isn't counted. `0.0` and `-0.0` are one value. Only `count` needs it, so go on refusing `sum(DISTINCT x)`. Start in `plan.rs`, and let the compiler lead you.

Then, from your lab directory, run:

~~~bash
bash "$blueprint/3-tracks/data-infrastructure/03-a-query-engine/gate/run.sh" "$PWD"
~~~

`$blueprint` is your clone of the Blueprint. The gate compiles a copy of your code in a temporary directory, and takes about three minutes. The first line of its output names the seed. To repeat a run, set it: `GATE_SEED=7 bash ...`.

| Check | Passing result |
|---|---|
| Random questions | 4,020 questions about small tables full of traps get DuckDB's answers: in the simple engine, in the fast one, with and without the rules, on many threads, and with a memory limit of zero |
| `count(DISTINCT ...)` | 2,400 more, in the simple engine, the fast one, and without memory |
| Skipping | A question about 20 minutes reads less than a twentieth of the file |
| Memory | With a limit of 4 MB, groups, sorting and a join stay below 90 MB for the whole process, and well below what they take without a limit |
| Planted bugs | Eight bugs, one at a time, are caught, from a condition below a left join to rows that wait in the wrong part |

You may change how things work inside. What has to stay: the programs `engine` and `tables` with their options, and `File` in `py/colfile.py`.
