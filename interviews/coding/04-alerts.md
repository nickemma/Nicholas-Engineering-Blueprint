# Round 04: alerts from logs

> 45 minutes · Start your clock now

## The question

Each of your servers writes its own log. Last night something went wrong, and you want to know when. Build a program that reads the logs of all servers together:

~~~bash
./alerts -window 60s -percent 10 -min 20 server1.log server2.log server3.log
~~~

A line has four parts: the time, the status code, how many milliseconds it took, and the path.

~~~text
2026-12-29T10:00:00.041Z 200 12 /api/jobs
2026-12-29T10:00:00.187Z 503 3000 /api/jobs/7
~~~

Think of all the lines in one order, by their time. The **window** at a time *t* holds the lines that are later than *t* − 60 s, and not later than *t*. The alert is **on** while the window has at least `-min` lines and at least `-percent` percent of them have a status of 500 or more.

Print a line each time the alert changes, with the time of the log line that changed it:

~~~text
on 2026-12-29T10:02:31.264Z
off 2026-12-29T10:04:02.918Z
~~~

- The alert starts off. It's looked at after each line. If several lines have the same time, it's looked at once, after the last of them.
- Each file is in the order of time. The files overlap, one can be empty, and their order on the command line means nothing.
- The logs of a day are larger than your memory. The checker allows 48 MB for 70 MB of logs, which is plenty for what you need to keep.
- Skip a line that you can't read. If there were any, print `skipped N` to standard error at the end. Lines may end with `\r\n`, and the last one may have no end.
- If a file can't be opened, print its name to standard error and exit with 2.

All times are in UTC and have three digits after the second, in the logs and in your output.

<details><summary>Stuck after ten minutes?</summary>

If you hold one line of each file, you know the next one of all of them. And of the lines in the window, you need less than the whole line.
</details>

## When the time is up

~~~bash
python3 interviews/coding/check.py alerts ./alerts
~~~

It takes about 15 seconds.

## Follow-up questions

Five minutes each, out loud.

1. The files are still being written, and you should warn within seconds. When do you know that no older line will come from a server that's gone quiet?
2. The clock of one server is three seconds behind. What does your output say, and could you notice?
3. At night there are so few requests that `-min` is never reached. One in three fails, and nobody hears about it. What do you do?
4. The alert goes on and off 40 times an hour. Your colleagues have begun to ignore it. What do you change, and what do you lose?

Then the [score sheet](README.md#the-score-sheet).
