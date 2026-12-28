# Self-check · A query engine

| Lesson | Explain from memory |
|---|---|
| 01 | What are the steps of a plan, and in which order do they run? Why does a plan have numbers for columns, not names? |
| 02 | What is `NULL = NULL`? When is `x OR NULL` known? Why keep a slow engine? |
| 03 | Where does the time of the row engine go? Why isn't the largest batch the fastest? |
| 04 | Which two things can share a hash? Why must the hash of an unknown value ignore what's stored under it? |
| 05 | Which side goes into the hash table? What does a left join give for a row without a partner? Do two unknown keys match? |
| 06 | How far down may a condition go? What stops it at a left join, at `LIMIT`, at a group? |
| 07 | What does the engine know about a table before it reads it? Which assumption makes a guess wrong? |
| 08 | What must threads share, and what not? Why don't eight cores make it eight times as fast? |
| 09 | What does a group do when memory is full? And a join, a sort? Why does a part need another hash than the table in it? |

## Rebuild it from memory

Draw the plan for this question, first as written, then as it should run:

~~~sql
SELECT t.country, count(*), avg(e.units)
FROM events e JOIN tenants t ON e.tenant = t.tenant JOIN prices p ON e.kind = p.kind
WHERE e.type = 'finished' AND t.seats > 100
GROUP BY t.country ORDER BY 2 DESC LIMIT 3
~~~

Write beside each step how many rows come out, how much memory it holds, and what each thread has for itself. Which step runs alone? What happens in each if there are only 10 MB?

Then judge a slow query at work. It joins a table of two billion orders with one of 30 million customers, takes 40 minutes, and took two until last week. The plan guesses 1 row after the filter on the customers, and there were 4 million. What happened inside the join? What do you look at to find out why the guess changed? What do you do today, and what so that it doesn't come back?

Last, a colleague writes `LEFT JOIN payments p ON ... WHERE p.state <> 'failed'` to find all orders except those with failed payments. Which orders are missing? Write down both ways of saying it right, and what each means for an order without a payment.

Check the drawing with [lesson 06](lessons/06-do-less.md) and [lesson 07](lessons/07-the-order-of-the-joins.md), and the last question with [lesson 05](lessons/05-joins.md).
