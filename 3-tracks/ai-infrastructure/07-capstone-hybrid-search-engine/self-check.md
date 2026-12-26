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

## When conditions change

Interviewers like to change one condition and ask what you'd do now. Decide first, and only then open the answer.

**1.** There's a better embedding model. You want to use it, for a collection that's searched day and night. Can you change over post by post?

<details>
<summary>One good answer</summary>

No. Vectors of two models have nothing to do with each other. A question from the new model, compared with a post from the old one, gives a number, and the number means nothing. Nothing would fail. The results would just be bad, and you know how hard that is to see: only the judged questions showed that fusing on each shard was wrong.

So build a second index beside the first: embed all posts anew, and send new posts to both. Run the judged questions against both, with an interval. Then switch the questions and the index in one step, and keep the old one until you're sure. It needs twice the space for a while. The keyword half stays the same through all of it. [lesson 03](lessons/03-put-the-model-in-front.md) for the model, [lesson 02](lessons/02-scatter-and-gather.md) for the judged questions.

</details>

**2.** A campaign brings 800 searches a second. Your system manages about 150 with the model. The product team says: "Never refuse anybody." What do you show them?

<details>
<summary>One good answer</summary>

What happens then. Without a limit, everyone gets in, everyone waits, and time runs out for nearly all: at 800 a second, most answers were incomplete. With a limit at the front, 530 a second were complete, and the rest got a clear "no" at once ([evidence](evidence/README.md)). Refusing some is what lets the others be served.

Offer something better than yes or no. A search by words alone costs a fraction of the time, and its answers were nearly as good on the judged questions, 0.317 and not 0.335. So under pressure, leave out the model for some, and *say* so in the answer. Then nobody is refused, and nobody is fooled. [lesson 07](lessons/07-measure-it-and-write-it-down.md) for the limits, [lesson 03](lessons/03-put-the-model-in-front.md) for the search without the model.

</details>

Use the [lessons](README.md) and [reference evidence](evidence/README.md) to check your reasoning.
