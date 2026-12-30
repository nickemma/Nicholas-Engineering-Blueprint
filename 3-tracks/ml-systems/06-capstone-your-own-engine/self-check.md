# Self-check · Your own inference engine

| Lesson | Explain from memory |
|---|---|
| 01 | What does a stream look like on the wire? What does `[DONE]` promise? How do you notice that a client is gone while you have nothing to send? Why refuse a field that you don't know how to honour? |
| 02 | Which thread may touch the pages, and how do the others get what they want? Where are people counted, and why there? What happens between `SIGTERM` and the end? Why die after an error in a step? |
| 03 | Name the five promises. Which of them would a normal test have checked? What did three kills hide? Why does the keeper wait longer each time? |
| 04 | Why compare words before speed? Why did five answers differ in the middle, and how was that proved? What are the three things that can hold up a step? What were the two causes of the slow crowd, and why was the first measurement of the cure wrong? |
| 05 | What does your server not promise? |

## Rebuild it from memory

Draw the path of one request, from the socket to the pages and back, with every thread and every queue. Mark the places where somebody may wait, and write next to each who it is and for how long at most. Then cross out the client at each of three moments: while it waits in line, while its prompt is read, and between two words. Who notices, and what's cleaned up?

Then plan a comparison. A colleague says that their server is twice as fast as yours, with a table to prove it. Write down five questions whose answers could make the table worthless.

Last, a server writes 40 tokens a second for one person on a GPU where reading all the weights takes 9 ms. What are the possible reasons, and which measurement would you make first?

Check the drawing against `py/door.py` and `py/desk.py`, and the plan against [lesson 04](lessons/04-against-a-reference-engine.md).
