# Gate · High assurance

In `case.json`, there's an assumption: "Revoke gets a list of all nodes." In real life, machines come at any time. A new one can start in the very moment in which somebody turns a key off. Who tells it? Get rid of this assumption.

**First, the drawing.** Add a variable `joined` to `model/Keys.tla`: the set of the nodes that are there by now. At the beginning, not all of them are. A new move `Join(n)` adds one, at any time: before, during and after a revocation. Only a node that has joined can be asked anything. Leave the other names as they are.

Think about *when* Revoke looks at who's there. Before the store knows, or after? Draw both, and let TLC tell you.

**Then the code,** in `keys/cluster.go`:

~~~go
c := NewCluster(store, lease, time.Now) // now with the clock, like NewNode
n := c.Join()                           // gives you a *Node
c.Revoke("bo")                          // tells all nodes that there are
~~~

And the comparison in `model_test.go` has to know the new move, too. (It will complain by itself.)

**Second, a quick check.** Write `check.sh`. It ends with 0 only if everything holds. The gate makes twelve mistakes in copies of your lab and starts it each time. `case.py` is too slow for that; it's for the night. Aim at half a minute, and think about what *could* be wrong and still look green:

- A model that has lost a move, or a promise that says less than before. Both make TLC happy.
- A comparison that doesn't compare.
- A case whose words don't fit together any more. (`case.py` has a function for that, and it needs no time at all.)

**Third, the case.** Take the assumption out. Bring claims, evidence and doubts up to date. At the end, the gate runs `case.py`, with everything in it.

From your lab directory:

~~~bash
bash "$blueprint/3-tracks/security/06-high-assurance/gate/run.sh" "$PWD"
~~~

`$blueprint` is your clone of the Blueprint. The gate works in a copy. It took three and a half minutes on our machine with 16 cores. With four, get yourself a coffee.

| Check | Passing result |
|---|---|
| Your own check | `./check.sh` ends with 0, in less than three minutes, also when several copies run side by side |
| Nodes that join | Four tests, one of them with a node that comes in the worst moment |
| The drawing | The promise holds in the gate's own words, and TLC shows that nodes really join, before, during and after |
| Twelve mistakes | Your `check.sh` notices each one, and says yes to a copy without a mistake |
| The case | `case.py` has nothing to complain about, and the assumption is gone |

What has to stay are the lines that the gate changes. If it can't find one, it says which.
