# Gate · Tables on object storage

First, the change that people ask for most, and that no lesson has shown you: an **upsert**. A file with rows arrives. Rows whose key is in the table already replace the old ones. The others are added. All of it is one commit:

~~~bash
target/release/lake data/lake upsert events job new.col   # upsert TABLE KEY FILE...
~~~

- Several files are one change. The same key twice in them, or a row without a key, is refused, and the table stays as it was.
- Only files that have one of the keys are written again.
- If two upserts bring the same *new* key at the same moment, it's there once afterwards. Think about lesson 07, and about what Ada and Ben did.
- It gets through while a loader appends all the time, and while a compaction runs.

Then, from your lab directory, run:

~~~bash
bash "$blueprint/3-tracks/data-infrastructure/04-tables-on-object-storage/gate/run.sh" "$PWD"
~~~

`$blueprint` is your clone of the Blueprint. The gate compiles a copy of your code in a temporary directory, and takes about two minutes. The first line of its output names the seed. To repeat a run, set it: `GATE_SEED=7 bash ...`.

| Check | Passing result |
|---|---|
| Random histories | Four tables go through 28 random changes each: appends, upserts, deletes, columns that come and go, compaction, expiry, clean-up. After each, the rows are right, and older versions still say what they said |
| Upserts at the same time | Five upserts with the same keys leave each key once, with one writer's whole row |
| A crowd | Four upserts, 25 appends and three compactions at the same time lose nothing |
| Power cuts | After each of 15, the table is as before or as after. A lost answer doesn't count twice. At the end, the store holds exactly what the table needs |
| Care | An upsert of three keys replaces one file of 20. A clean-up doesn't hurt a loader at work |
| Planted bugs | Eight bugs, one at a time, are caught, from a commit that overwrites to a column that comes back |

You may change how things work inside. What has to stay: the program `lake` with its commands, the variables `LAG` and `LOSE_REPLY`, and the folders `data`, `manifests` and `snapshots`. Rows of the lessons' code that the gate changes to plant a bug have to stay recognisable, and it tells you if it can't find one.
