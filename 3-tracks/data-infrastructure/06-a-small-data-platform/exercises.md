# Exercises · A small data platform

Three separate projects, without solutions. They're optional: the capstone is done when [its gate](gate/README.md) passes. Copy your lab into a new directory for each.

## Exercise 1: every minute, not every night

A customer wants to see today's usage, and not only yesterday's.

### What you hand in

- **A loop** that collects, builds and ships once a minute, with Kafka as the log.
- **A new promise** with a number in it, like "an event is in the lake after at most three minutes", and a check for it.
- **`NOTES.md`**: versions, files and requests after one hour, with and without tidying up, and how old the newest event was over time.

### Done when

1. The promise holds for an hour while something dies every five minutes.
2. The check notices within two minutes when the collector has stopped, although all steps are green.
3. Questions about last week are as fast at the end of the hour as at the beginning.

### Hints

Which step takes longest if only a few events are new? A day that's replaced every minute is written 1,440 times. What would you put into the lake instead for today, and when do you replace it by the whole day?

## Exercise 2: who may see what

Acme's people should ask any question about their own usage, and never see anybody else's.

### What you hand in

- **A service** in front of the cluster: HTTP in, rows out, and a token that says who's asking.
- **A rule** that's applied in the *plan*, and not in the text of the question.
- **`NOTES.md`**: ten ways in which you tried to get around it, and what stopped each one.

### Done when

1. Random questions from Acme give the same rows as in a lake that has only Acme's data.
2. Error messages, `--explain` and the time that a question takes don't tell how many customers there are. If one of them does, say so.
3. One customer with a very large question doesn't slow down another one by more than a factor of two.

### Hints

Where in the plan does the condition have to go so that no join, no left join and no total ever sees a foreign row? What does a sum over nothing look like? For the third point, think about who gives tasks to workers.

## Exercise 3: move out

The company buys a product, and your lake has to go there.

### What you hand in

- **`export-iceberg`**: your tables as Apache Iceberg tables with Parquet files, without stopping the nights.
- **A comparison** that runs every morning while both exist.
- **`PLAN.md`**: the day on which the new one becomes the real one, how you'd notice that it was a mistake, and the way back.

### Done when

1. DuckDB and PyIceberg read the exported tables, and all totals agree for 14 rehearsed nights with accidents.
2. A forgotten customer is gone in both.
3. The way back has been tried, and not only written down.

### Hints

You can write a manifest by hand after [Iceberg by hand](../04-tables-on-object-storage/lessons/07-iceberg-by-hand.md), or let PyIceberg do it. Which of the two sides is the truth while both exist? What happens to a day that's replaced in one of them, and then the power fails?
