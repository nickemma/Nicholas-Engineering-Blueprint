# Self-check · Columnar storage

| Lesson | Explain from memory |
|---|---|
| 01 | Which questions are cheap by column, and which by row? What does the disk really read when you ask for a few bytes? |
| 02 | Why is the footer at the end? What does the first read fetch? How do you store that a value isn't known? |
| 03 | When does each encoding win? What do sorted values, repeated values and small numbers have to do with it? How do you choose without trying? |
| 04 | What may statistics say wrongly, and what never? Why is the upper bound of a long text special? What can a Bloom filter not answer? |
| 05 | What are the four kinds of nothing? What do repetition level and definition level say? |
| 06 | What does a checksum prove? What can you check a claim against? Why does a format need limits? |
| 07 | What are pages for? Where do you look if a Parquet file is too large? What must an old reader do with a new file? |

## Rebuild it from memory

Draw a file with two row groups and three columns, with all offsets that the footer holds. Then follow one question through it: *the sum of `units` for tenant-150, between 9 and 10 o'clock*. Mark each read, and write next to it why it can't be avoided.

Then judge a table at work. It's 4 TB of Parquet, with one file for each hour and each of 300 machines that write it. People ask for one customer over a month, and each question reads nearly everything. Row groups have 2,000 rows. What do you look at first? What do you change, and in which order? What does the change cost those who write?

Last, a colleague wants to save space, and proposes to store prices as 32-bit floats. Write two sentences about what will happen to an invoice, and one proposal that saves as much without that.

Check the drawing with [lesson 02](lessons/02-a-file-format-of-your-own.md) and [lesson 04](lessons/04-skip-what-cant-match.md), and the table with [lesson 07](lessons/07-against-parquet.md).
