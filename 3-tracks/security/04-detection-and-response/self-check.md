# Self-check · Detection and response

| Lesson | Explain from memory |
|---|---|
| 01 | Why may a stranger's program run in the kernel at all? What does the verifier prove, and what doesn't it know? |
| 02 | Why isn't a pid a name? Why does the sensor count what it has lost? |
| 03 | Why does a hook at the decision see more than one at the system call? What does it see less of? |
| 04 | What does a chain of hashes prove? Who can still lie, and what stops them? |
| 05 | Which two kinds of cases does each rule need? What does it mean if nobody misses a condition? |
| 06 | Why are most calls wrong, even if a rule nearly never is? Why was the second week so important? |
| 07 | How do you hide an attack behind harmless events? What did the first shortcut cost? |
| 08 | In which order do you lock, look and end? What's the difference between "no evidence" and "didn't happen"? |

## Rebuild it from memory

Draw the way of one event: from the moment in which a program opens `/etc/shadow` to the telephone that rings. Write next to each arrow how the event could get lost there, and how you'd notice.

Then take one rule. Say it as a sentence, name an honest program that it might catch by mistake, and say how you'd let that program through without letting an attacker through with it.

Last, a conversation. It's three in the morning, the shop is down because you've locked its process, and the boss asks: "Can't we just restart it?" What do you answer? What do you need for that answer, and which of it do you have?

Check the drawing with [lesson 04](lessons/04-a-record-you-can-trust.md), the rule with [lesson 06](lessons/06-the-alarm-that-cries-wolf.md), and the conversation with [lesson 08](lessons/08-from-alarm-to-postmortem.md).
