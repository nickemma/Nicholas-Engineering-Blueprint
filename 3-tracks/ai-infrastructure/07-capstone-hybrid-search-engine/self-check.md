# Capstone: a hybrid search engine · Self-check

Write an answer before reopening the lessons.

1. A shard is full. Why is refusing a search at once kinder than letting it wait? What would happen to the ones already in line?
2. A client hangs up in the middle of a search. Why must the search's permit stay taken until the work ends?
3. Each shard could return its ten finished results. Work through an example where the coordinator then puts the worst post first.
4. Each shard counts how rare a word is in its own quarter of the posts. Why did that change the order of most answers and the quality of none? When would it matter?
5. Why does the model get a time limit of its own, and what were the three things that broke when it was taken away?
6. The model is down. Why does a search carry on, and a write not?
7. A copy fetches the list of files first, then the files, and saves the list last. For each of the two orders, say what goes wrong if you swap them.
8. A copy hasn't heard from its leader for ten seconds. What are the two explanations, and why does it matter that the copy can't tell them apart?
9. Why doesn't a program promote the copy when a leader dies? What would you need to build before you let it?
10. One shard in four is slow once in a hundred requests. How often is a search slow? What about a hundred shards?
11. Second requests cured slowness in one experiment and caused it in the next. What was different, and what does the budget do about it?
12. Which of these should count against a replica: a refused connection, "too busy", "still copying", a bad question, losing a race by 10 ms? Defend each one.
13. The chaos run checks promises instead of answers. State one promise exactly, including its timing, and say why a change that wasn't confirmed needs special care.
14. Name a bug that the chaos run can't find, and say what would find it.
15. At 300 questions a second, a quarter as many answers used the model as at 150, and p50 looked better. Explain both.
16. Use Little's law to choose a limit for a server that answers in 40 ms and can do 200 a second. What happens if you choose ten times as many?
17. A search says `"missing":[]`. What exactly does that promise?
18. A client was told "written". List what would have to go wrong for that post to be lost.

Use the [lessons](README.md) and [reference evidence](evidence/README.md) to check your reasoning.
