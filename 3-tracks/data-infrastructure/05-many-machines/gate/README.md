# Gate · Many machines

First, the weakness that lesson 05 has left: a stage waits for its slowest task. A machine that's alive, but has a twentieth of its usual speed, holds up everybody. It isn't dead, so nobody takes its work away.

Teach the coordinator to give such a task to a second worker **as well**. The first answer counts, and the other one doesn't. This is called *speculative execution*, or a *backup task*:

- When a worker has nothing to do, and a task has been running for much longer than the others needed, the free worker gets a copy.
- An answer that comes too late changes nothing, not in this stage, and not in the next one. Think about what the slow worker's connection still has to deliver when you give it its next task.
- When all tasks have an answer, the stage is over, and nobody waits for the slow worker.
- A slow worker isn't dead. What it has made before is still good, and nothing of it is made again.

Then, from your lab directory, run:

~~~bash
bash "$blueprint/3-tracks/data-infrastructure/05-many-machines/gate/run.sh" "$PWD"
~~~

`$blueprint` is your clone of the Blueprint. The gate compiles a copy of your code in a temporary directory, and takes about five minutes. Some checks look at the clock, so don't let anything large run beside it. The first line of its output names the seed. To repeat a run, set it: `GATE_SEED=7 bash ...`.

| Check | Passing result |
|---|---|
| Random questions | 1,560 questions about small, ugly tables get DuckDB's answers, with one, two and three workers |
| Death | One or two of four workers are killed at random moments, and the answer stays the same. If all die, there's an error, and not half an answer |
| Silence | A worker that's frozen for some seconds changes nothing, and can be asked again afterwards |
| A favourite key | No worker does more than 42 percent of the work, although one key has three fifths of the rows |
| Order | Workers have no files left when a question is over, or when its coordinator dies. A question's own mistake ends it at once |
| A slow worker | With one of four at a twentieth of its speed, a question takes at most twice its usual time, and two seconds |
| Planted bugs | Eight bugs, one at a time, are caught, from counts that are counted to a dead worker's rows |

You may change how things work inside. What has to stay: the programs `cluster` and `worker` with their options, and the engine's `engine` and `tables`. Lines of the lessons' code that the gate changes to plant a bug have to stay recognisable, and it tells you if it can't find one.
