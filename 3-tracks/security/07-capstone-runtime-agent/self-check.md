# Self-check · The runtime agent

Answer from memory first. If you have to look, that's the lesson to read again.

1. Why does the kernel's half refuse before it reports, and what does it do if there's no room for the report?
2. A policy has a list of what's allowed. Why not one of what's forbidden?
3. Somebody without any rights starts their own program, and the kernel says that it's called `/srv/shop`. How?
4. Why does each try in the table have to work without a policy?
5. The desk checks a signature, and so does the agent. Which of the two could you leave out?
6. Ada has signed it, and the agent still doesn't take it. Name two good reasons.
7. The agent is dead. What holds, what doesn't, and where are the reports?
8. A service has been started again, and it had no policy. What had happened, and why did nobody notice?
9. Nothing was refused during the trial. When does that mean nothing?
10. You've lost 280,000 reports. What do you know, and what don't you?

<details><summary>Answers</summary>

1. The refusal is the job. If the buffer is full, it counts one more in `LOST`, and still says no.
2. The list of what a service needs is short and has an end. The other one doesn't.
3. In a user namespace, anybody is root. There, they've given themselves another root directory, or put a mount over the file. The path was right, only not from where you stand.
4. Or else it proves nothing. Perhaps the port was closed all the time.
5. The desk's. It's only there so that Ada sees a mistake quickly. The agent doesn't trust the desk.
6. It isn't newer than the one that the agent has. Or there's a word or a path in it that doesn't mean anything.
7. The rules hold, because the programs and maps have names in the kernel's file system. New policies don't arrive, and a new service gets nothing. The reports wait in the buffer, until it's full.
8. It has got a new control group, with another number. The map had only the old one, and "not in the map" meant "not our business".
9. If hardly anything was asked: a quiet machine, a weekend, a job that only runs once a month.
10. Somebody has made a lot of noise, and nothing of it was allowed. You don't know what they really wanted. Go and look.

</details>
