# Exercises · The runtime agent

There are no solutions here. Each one tells you when you're done.

## 1. Reading

Your policy says nothing about reading. Whoever is in the shop can read its password from `/srv/settings`, and every order. Add `reads`.

**Done when:** a policy with `reads` refuses `/etc/passwd` and lets the shop work, you've measured what it costs a visitor (a service reads far more files than it writes), and you can say how long the list got, and what you did about libraries.

## 2. The file, and not its name

`/bin/cat` is a name. If somebody has changed the file behind it, your rule still says yes. Let a policy ask for the hash of a program, too.

**Done when:** a changed `/bin/cat` is refused, and an update of the machine's packages doesn't stop the shop. The second part is the hard one. Look at `bpf_ima_file_hash` and at what `fs-verity` does, and write down why you chose which.

## 3. A trial for each service

A trial counts all questions of the first machine. If it has no bank, then it proves nothing about the bank's policy.

**Done when:** a policy that changes two services passes only after both have asked enough, on any machine that has them, and a test shows that the old desk would have let it pass.

## 4. A letter that gets old

A desk that says "nothing new" is believed forever. Give the agents a way to notice that they're being kept in the dark.

**Done when:** an agent that hears nothing but "nothing new" from a taken-over desk says so after an hour, and doesn't when the real desk was only switched off over the weekend. Or you can explain why it can't tell the two apart, and what it does then.

## 5. In front of Switchyard

Put your Switchyard into the VM instead of the shop: the gateway, a worker, and a policy for each.

**Done when:** you've found the policies by watching, your load test from the core runs with the same results in `refuse`, and you have the 99th percentile without and with the agent, in turns, with enough rounds to say whether there's a difference.

## 6. Let a machine look for ways around

Your table comes from what people have thought of. Write a small fuzzer: a process in the shop's group that makes system calls with random, but sensible, arguments, and a second one outside that looks at what has changed: files, processes, connections.

**Done when:** it finds the hole that you had before you added `path_link`, if you take that hook out again, and you've let it run for a night with all of them.
