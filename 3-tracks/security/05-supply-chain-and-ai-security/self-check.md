# Self-check · Supply chain and AI security

| Lesson | Explain from memory |
|---|---|
| 01 | What can a list of ingredients tell you, and what can never be on it? When does a known hole not concern you? |
| 02 | When does a library's code run for the first time? What did the cage stop, and what didn't it stop? |
| 03 | Why do two builds of the same source differ? What do you know if they don't? |
| 04 | What does a signature say, and what doesn't it say? Why two builders? |
| 05 | Which parts of a proposed change come from a stranger? What may a job never see at the same time? |
| 06 | Why can loading a model be the same as running a program? What can a file of plain numbers still do to you? |
| 07 | Which three things make an agent dangerous together? Why does the guard never look for bad words? |

## Rebuild it from memory

Draw the way of one line of code: from the moment in which somebody writes it to the customer's machine. Mark every place at which somebody could change it. Next to each one, write which of your checks would notice, and whether anybody would be looking.

Then take the gatekeeper. Name six reasons for which it refuses, and for each one, tell the story of the attack behind it.

Last, a conversation. A colleague wants an agent that reads all support letters, looks up the orders, and answers by itself. "The model is really good now," they say. "And I've written into the prompt that it mustn't do anything bad." What do you ask first? What would you let it do alone, what not, and how would you show that you're right?

Check the drawing with [lesson 05](lessons/05-the-machine-that-builds.md), the gatekeeper with [lesson 04](lessons/04-where-it-comes-from.md), and the conversation with [lesson 07](lessons/07-an-agent-that-may-be-fooled.md).
