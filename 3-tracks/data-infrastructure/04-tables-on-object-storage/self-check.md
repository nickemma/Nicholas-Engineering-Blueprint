# Self-check · Tables on object storage

| Lesson | Explain from memory |
|---|---|
| 01 | What doesn't a bucket have that a directory has? What does one request cost, and a hundred at once? Which promise decides between two writers? |
| 02 | What are the three levels between a table's name and its rows? Which single write makes a change visible? |
| 03 | What does a writer do whose commit was refused? How does it recognise its own work? What limits commits per second? |
| 04 | What is a column's identity? What does an old file say about a new column? Why is no number used twice? |
| 05 | When is a deleted row really gone? In which order does expiry delete? What's an orphan, and how old must it be? |
| 06 | Why are small files slow, even with few rows? What must a compaction check at its commit? |
| 07 | Who decides which version of an Iceberg table is the current one? Where's the number of a column? Why isn't the folder the table? |

## Rebuild it from memory

Write down, as a list of requests, what happens when two loaders append to version 7 at the same moment, and the answer to the winner's commit gets lost. For each request, write who sends it, and what comes back. Then cross out one request after the other, and say what could go wrong without it.

Then judge a table at work. A streaming job commits every ten seconds, and a delete job runs every hour for customers who have left. For a week, the delete job has failed every time with "too many concurrent changes". Questions get slower every day, and the bucket has 40 times as many bytes as the table. What do you look at first? What do you change today, and what for good?

Last, a colleague writes a script that copies the table to another bucket, object by object, while the loaders go on. What will the copy be? How would you do it?

Check the list with [lesson 03](lessons/03-two-writers-at-once.md), and the table with [lesson 05](lessons/05-deletes-and-old-versions.md) and [lesson 06](lessons/06-small-files.md).
