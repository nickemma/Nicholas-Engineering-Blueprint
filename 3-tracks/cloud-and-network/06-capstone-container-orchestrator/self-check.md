# Capstone: a container orchestrator · Self-check

Write an answer before reopening the lessons.

1. The agent reads the list five times a second, and nearly always finds nothing to do. Why is that better than being told about changes?
2. Why must a replica that's being stopped still be reported?
3. When our agent dies, its containers die too. Kubernetes' kubelet can be restarted without that, and picks up its running containers again. What would our agent need for it?
4. A replica answers `/healthz` and still returns errors to everybody. Whose job is it to notice?
5. Why does the scheduler count what replicas asked for, and not what they use?
6. A replica asks for far more than it needs. Who pays for that? And if it asks for too little?
7. `Choose` looks at one replica at a time and never moves one that's already running. Describe a situation in which that finds no place, although there is one.
8. Your nodes stand in three buildings, and each building can lose its power. What would you change, and what does `Node` need for it?
9. Why does a moved replica get a new ID, and isn't simply given another node?
10. The state file says that web-k3f9ab is on node a. Node a's report doesn't mention it. Name two reasons, and say what `Step` does in each case.
11. Two of three nodes are cut off from the control plane, but clients can still reach them. What happens? Is it what you'd want?
12. There's one `orchd` and one disk. What would you have to add so that another machine could take over, and where in Core 07 did you build it?
13. Why does the door get "I don't know yet" from a fresh `orchd`, and not a short list?
14. "Fewest requests" sends work away from a slow replica. What does it do with a replica that's broken and answers `500` at once? What would you change?
15. There's one door, so it's the part whose death everybody notices. What would two of them need from each other, from `orchd`, and from the clients?
16. When does it make sense to send a request to a replica that isn't ready?
17. Why must the new replica be *ready*, and not just running, before an old one goes?
18. Remove `d.seen.After(since) ||`. Which test fails? Tell the story, step by step, of the request that would be lost.
19. `web` could also catch `SIGTERM` and finish its requests itself. Why should a real service do that although we have the doors?
20. Version 4 answers `/healthz`, and answers every real request with an error. What does our rollout do? What would have to change?
21. Why does the check for "nothing is left behind" first start one replica on each node?
22. `chaos.py` never kills the door. Why not? What would you have to change, in the system and in the promises?
23. Which faults can't this lab produce at all? Pick one that worries you, and say how you'd make it.
24. Your chaos run has passed 50 times. What do you know now, and what don't you?
25. Ask for `web` and get `503`. Ask again and get `502`. What's the difference, and which of the two may have changed something?
26. What's the difference between a quota and a weight for processor time? Why did an experiment with a quota show nothing?
27. Placing 3,000 replicas took half a minute. Why did that make every node look dead, and why did the cluster survive it by luck?
28. Four times in this capstone, "I don't know" was nearly taken for "no". Name them, and say what each would have cost.
29. Name three things that a real cluster on real machines can do to this design, and that your laptop never showed you.

## When conditions change

Interviewers like to change one condition and ask what you'd do now. Decide first, and only then open the answer.

**1.** You use `pack`, and your ten nodes are 86% full. That saves money. One node fails, and all is well. A week later, two fail at once. What happens?

<details>
<summary>One good answer</summary>

Count in nodes. The first time, 0.86 of a node had to find a place, and the nine others had 9 × 0.14 = 1.26 free. That worked. With two gone, it's 1.72, and the other eight have 1.12. A third of these replicas has nowhere to go, and waits.

So "how full may we be?" depends on how many nodes you want to be able to lose at once. For two of ten, it's about 80% at most, and less in practice, because the free space is in small pieces that a big container doesn't fit into. Decide also *who* waits, if some have to. And note what `pack` costs when things go wrong: its fullest node had 21 replicas and not 15, so each failure hits more at once. [lesson 02](lessons/02-decide-where-it-goes.md)

</details>

**2.** Some nodes move to a site with a bad line that's gone for five seconds now and then. Your lease is two seconds. What will you see, and what do you change?

<details>
<summary>One good answer</summary>

After two seconds, the control plane takes the node for dead and starts its replicas elsewhere, in the [evidence](evidence/README.md) within 2.3 seconds. Then the line is back, and for a moment there are too many. It repeats with each interruption: containers start and stop all the time, though nothing was ever broken. For a service where only one copy may run, it's worse, because for a while there are two.

Give these nodes a longer lease, ten seconds or more. The price is that a node that's really dead is also replaced later. The door in front helps less than you'd think. A dead node refuses the connection, and the door tries another replica at once. Over a line that's gone, nothing comes back at all, not even a refusal. So the door needs a short limit for the connection. And a `POST` that was already on its way may have arrived, so it can't simply be sent again. In the reference's test with a frozen node, two of 1,000 were lost like this. [lesson 03](lessons/03-keep-what-was-asked-for.md) for the lease, [lesson 04](lessons/04-put-a-door-in-front.md) for the door.

</details>

Use the [lessons](README.md) and [reference evidence](evidence/README.md) to check your reasoning.
