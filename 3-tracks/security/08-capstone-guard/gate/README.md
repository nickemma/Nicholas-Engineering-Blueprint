# Gate · The guard

The factory calls: "Readings are nice. But if a pump stops, we want the office to know." So the guard gets a second kind of message:

~~~json
{"machine":"pump-03","alarm":"stopped","at":1767000000}
~~~

And the office gets, in a frame with the readings, and in the machine's place:

~~~json
{"at":1767000000,"machine":"pump-03","alarm":"stopped"}
~~~

- There are three alarms: `door`, `overheat` and `stopped`. The last one is the most serious.
- An alarm has a machine and a time, and nothing else. A message is either a reading or an alarm.
- If a machine sends several alarms within one frame, the most serious one leaves.
- An alarm is told once, in the next frame. The last line of a frame counts it, like a reading.
- Everything that you've promised so far still holds. **Everything.** Read your lessons' comments again before you start.

`try LIST NOW`, `high`, `low`, `fuzz.sh`, `check.sh` and `lab.sh` keep their names and arguments.

Teach your own judge and your fuzzer what an alarm is. And then your tests: the gate makes seventeen mistakes in copies of your guard, and your `check.sh` has to notice each one. The lessons' tests miss two of them.

From your lab directory:

~~~bash
bash "$blueprint/3-tracks/security/08-capstone-guard/gate/run.sh" "$PWD"
~~~

`$blueprint` is your clone of the Blueprint. The gate works in a copy, with networks and images of its own that it takes away again. It takes about two minutes. While you're working on the reader, `run.sh "$PWD" quick` leaves the networks out.

| Check | Passing result |
|---|---|
| Your own check | `./check.sh` ends with 0, in less than four minutes, also when several copies run side by side |
| What may leave | 200,000 messages from the gate and three million from your fuzzer: every yes is right, no good message is refused, and your fuzzer gets alarms through |
| The two halves | Alarms arrive, nothing is lost while the office says no, a loud factory looks like a silent one on the wire, nobody gets an answer, a strange bit stops the guard, no frame is longer than 4,096 bytes, and 300 connections don't make 300 threads |
| Two networks | A program in the low side's place finds no way back, and no frame is missing after an outage and a flood |
| Seventeen mistakes | Your `check.sh` notices each one, and says yes to a copy without a mistake |

What has to stay are the lines that the gate changes. If it can't find one, it says which. The time isn't judged, because it depends on your machine.

## Export

Write `results/README.md` and the last section of `DESIGN.md`, `## What changed`. Then:

~~~bash
bash "$blueprint/3-tracks/security/08-capstone-guard/gate/export.sh" "$PWD" results ~/guard.tar.gz
mkdir /tmp/review && tar -xzf ~/guard.tar.gz -C /tmp/review
cd /tmp/review/guard && bash gate/run.sh .
~~~

The archive has your source, this gate, your `DESIGN.md` and your results. Compare them with the [reference evidence](../evidence/README.md).
