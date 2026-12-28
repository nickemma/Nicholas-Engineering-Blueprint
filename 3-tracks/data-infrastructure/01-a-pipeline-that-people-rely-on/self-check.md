# Self-check · A pipeline that people rely on

| Lesson | Explain from memory |
|---|---|
| 01 | What's a grain? When does a join multiply rows, and how do you see it before you run it? What does `WHERE` do with a `NULL`? |
| 02 | What does a window function leave alone that `GROUP BY` changes? How do you keep the first of several copies? What's in the frame if you don't write one? |
| 03 | Why does the position belong into the file's name? What does a kill leave behind at each point? Which is worse, writing first or noting first? |
| 04 | What are facts and dimensions? Why does a price have a period? Why are amounts whole numbers? |
| 05 | Which two times does an event have? How do you know which days to rebuild? Which copies does `MERGE` not notice? |
| 06 | What does idempotent mean? What does a changed rule require? Why are invoices a table of their own? |
| 07 | How does dbt know the order? What's a test, really? Which events does `day > max(day)` lose? |
| 08 | What's a logical date? Where's the scheduler's state? What must be true of a task that may be retried? |
| 09 | What does a contract check, and what can't it see? Why does the audit run before the commit? What stops, and what only warns? |

## Rebuild it from memory

Draw the way of one event, from Kafka to the invoice. At each arrow, write what happens if the process dies there, and what the next run does.

Then plan another pipeline. Shops send their sales as files, once an hour. Some shops send a file again if they aren't sure that it arrived. A sale can be cancelled for 30 days. The report shows revenue by day and shop. Which tables do you make, and what's the grain of each? Which days does a new file touch? What does a cancelled sale do to a month that was already reported?

Last, a colleague shows you this query, and says that revenue doubled in November. Name three things that you check, in order:

~~~sql
select date_trunc('month', s.sold_at) as month, sum(s.amount) as revenue
from sales s join shops h on h.shop = s.shop join managers m on m.shop = s.shop
group by month;
~~~

Check the drawing with the kills in [lesson 03](lessons/03-collect-the-events.md) and [lesson 05](lessons/05-late-and-duplicate-events.md), and the query with [lesson 01](lessons/01-ask-the-events-a-question.md).
