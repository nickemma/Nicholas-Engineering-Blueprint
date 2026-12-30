# Gate · The runtime agent

The shop's team needs an exception: once a year, for one hour, `sort` may run. You know what happens to exceptions. So yours have an end. A service in a policy may have one more field:

~~~json
"exceptions": [
  {"until": 1798560000, "starts": ["/bin/sort"], "writes": ["/srv/year/"]},
  {"until": 1798563600, "connects": ["10.0.0.7:443"]}
]
~~~

- `until` is in seconds since 1970, as `date +%s` prints it. Until then, what's in the exception is allowed. From then on, it isn't.
- **It ends on time, even if the agent and the desk are dead by then.** And it doesn't end earlier because the agent has started again.
- An exception only ever *adds* something. What the policy allows forever stays allowed, before and after the end. If two exceptions allow the same, the later end counts.
- An exception may have `starts`, `connects`, `listens` and `writes`, and each of them can be left out. A policy without `exceptions` still means what it has always meant. A word that nobody knows is still a mistake.
- An exception that was over before it arrived does nothing, and the policy is still good.

There are four traps. One of them has to do with directories inside of directories, and one with what's still pinned in the kernel from yesterday. The others are about clocks.

`agent`, `desk`, `tries` and the helpers in `guest/town.sh` keep their names and arguments.

Then your tests: the gate makes fifteen mistakes in copies of your lab, and your `check.sh` has to notice each one. The lessons' tests miss three of them.

From your lab directory:

~~~bash
bash "$blueprint/3-tracks/security/07-capstone-runtime-agent/gate/run.sh" "$PWD"
~~~

`$blueprint` is your clone of the Blueprint. The gate works in a copy, without the secret half of your key. It takes about four minutes with KVM. While you're working on the exceptions, `run.sh "$PWD" quick` leaves the mistakes out.

| Check | Passing result |
|---|---|
| Your own check | `./check.sh` ends with 0, in less than five minutes, also when several copies run side by side |
| The gate's day | 18 questions about exceptions, asked in a VM with a key of the gate's own |
| Ways around | 28 tries as the shop's user, of which only the two that you know are open, and 12 as root, all refused |
| Fifteen mistakes | Your `check.sh` notices each one, and says yes to a copy without a mistake |

What has to stay are the lines that the gate changes. If it can't find one, it says which. The time isn't judged, because it depends on your machine.

## Export

Write `results/README.md` and the last section of `DESIGN.md`, `## What changed`. Then:

~~~bash
bash "$blueprint/3-tracks/security/07-capstone-runtime-agent/gate/export.sh" "$PWD" results ~/agent.tar.gz
mkdir /tmp/review && tar -xzf ~/agent.tar.gz -C /tmp/review
cd /tmp/review/agent && bash gate/run.sh .
~~~

The archive has your source, this gate, your `DESIGN.md` and your results. The secret half of your key isn't in it. Compare them with the [reference evidence](../evidence/README.md).
