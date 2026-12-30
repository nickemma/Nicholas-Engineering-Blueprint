# Gate · A small data platform

One job is left, and no lesson has shown it to you. **A customer leaves, and asks to be forgotten.** By law, that's not a wish. Write:

~~~bash
cd pipeline
uv run python -m usage.forget birch
~~~

When it ends without an error:

- **No object in the lake has the customer's name in it.** Old versions of tables are objects, and so are manifests, with their lowest and highest values.
- **No raw file has it, either.** But the names of these files say which records they hold, and the collector checks that there's no hole.
- **In the warehouse,** nothing is left in `events`, `fact_usage` and `quarantine`.
- **Invoices that were sent stay.** Another law says so: a company has to keep its books. So `invoiced` doesn't change. What does your view `adjustments` say about a customer with invoices and without any usage? They don't get their money back.
- **It stays that way.** Some machines were offline, and their events arrive days later. They must not come back, in any of these places, and not hold up the build as "unknown customer" either.
- **It can be killed at any moment and started again,** like everything else here. All other customers keep their bills to the last unit.

Then, from your lab directory, run:

~~~bash
bash "$blueprint/3-tracks/data-infrastructure/06-a-small-data-platform/gate/run.sh" "$PWD"
~~~

`$blueprint` is your clone of the Blueprint. The gate works in copies, with small events of its own, and leaves your lake alone. It needs no bucket, no Kafka and no Airflow, and takes about four minutes. The first line of its output names the seed. To repeat a run, set it: `GATE_SEED=7 bash ...`.

| Check | Passing result |
|---|---|
| Fourteen nights | Each step dies up to twice, at one of its points or at a random moment. The bill, the events and the totals in the lake are right, compared with a sum in plain Python |
| The health check | It's silent when all is well. It notices a missing day, a missing line, a missing job, and a lake that agrees with itself but not with the warehouse. If it can't look, it says so |
| A backfill | A new rule for old days reaches the lake |
| Readers | Three people ask all the time while days are replaced twelve times, and always see whole days. A worker dies in the middle of a question, and the answer stays the same |
| Forgotten | All of the above, after six kills, and still after five more nights with accidents |
| Planted bugs | Eight bugs, one at a time, are caught, from a day that's crossed off too early to a check that's blind and happy |

You may change how things work inside. What has to stay: the names of the programs, the steps and the tables, the points of `FAULT`, and the store's variable `LAKE`. Lines of the lessons' code that the gate changes to plant a bug have to stay recognisable, and it tells you if it can't find one.

## Export

~~~bash
bash "$blueprint/3-tracks/data-infrastructure/06-a-small-data-platform/gate/export.sh" "$PWD" results ~/small-data-platform.tar.gz
~~~

The archive has the source of the programs and the pipeline, this gate, your `README.md` and `DESIGN.md`, and your results. In an empty directory, run `uv sync` in `pipeline/`, and `bash gate/run.sh .` checks it without the Blueprint. The export refuses the Blueprint's reference evidence, results without a README, and a `DESIGN.md` with an empty **What changed**.

Compare your outcome with the [reference evidence](../evidence/README.md).
