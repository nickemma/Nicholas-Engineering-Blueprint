# Self-check · Many machines

| Lesson | Explain from memory |
|---|---|
| 01 | Where does a stage end? What are the two halves of `count` and of `avg`? What does a worker know about the other workers? |
| 02 | What must be the same on all machines for a shuffle? When does a join copy one side, and when does it move both? Who sets the speed? |
| 03 | Why does one key slow down a whole job, and why don't more parts help? Which side of a join may be split? |
| 04 | What's the difference between dead and silent? What do you lose with a machine besides its task? Why is a share decided only once? |
| 05 | What does COST measure? Which limits of one machine are a good reason for many? |

## Rebuild it from memory

Draw the stages of this question for four workers: the ten customers with the most failed jobs, with their country. Write at each arrow how many rows travel at most. Then do it once more, for a table of customers that's as large as the events.

Now let the second worker die at the worst moment you can think of. Which tasks run again? Which rows are read twice, and why does none of them count twice?

Last, judge a job at work. A nightly job on 40 machines takes two hours. 799 of its 800 tasks are done after ten minutes. Somebody suggests 80 machines. What do you look at first? Name two causes that look the same from outside, and how you'd tell them apart.

Check your drawing with [lesson 02](lessons/02-move-rows-by-key.md), the death with [lesson 04](lessons/04-a-machine-dies.md), and the job with [lesson 03](lessons/03-one-key-with-most-of-the-rows.md).
