# Self-check · Identity and access

| Lesson | Explain from memory |
|---|---|
| 01 | How does a program prove who it is without a secret? What does the kernel say about it, and what does it not say? |
| 02 | Why does a deny beat an allow? Which mistake in a policy does nobody ever call you about? |
| 03 | What does "can become" mean? Why can your tool prove that there's a way, but not that there's none? |
| 04 | What does somebody get who may create Pods in a namespace? Why must a test look at the reason for a refusal? |
| 05 | What's the difference between "revoked" and "dead"? In which order do you act when a key gets out? |
| 06 | Which line of the check stops a phisher? Why is "she logged in two minutes ago" weaker than "she has signed this"? |

## Rebuild it from memory

Draw all the identities in your lab: programs, people, Pods, keys of customers. For each one, write down three things: how it proves itself, how long the proof is good, and who can end it earlier.

Then take one arrow that connects two of them. Say how you'd show that it's cut, and what the test would look like if it had a typo.

Last, a conversation. A colleague wants to give the pipeline admin rights, "only for this week, until the release". What do you offer instead, so that the release still happens? What do you write down, and what happens on Monday if nobody remembers?

Check the drawing with [lesson 01](lessons/01-a-program-without-a-password.md), the arrow with [lesson 04](lessons/04-a-pod-that-stays-a-pod.md), and the conversation with [the gate](gate/README.md).
