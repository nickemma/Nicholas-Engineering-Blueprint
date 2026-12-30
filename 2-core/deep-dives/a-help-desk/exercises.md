# Exercises · A help desk

Three separate projects, without solutions. They're optional: the module is done when [its gate](gate/README.md) passes.

## Exercise 1: an application that isn't yours

Take an open-source web application that you can run on your machine: a wiki, a shop, a forum. Fill it with as much data as a real one has after two years.

### What you hand in

- **`fill`**: a program or a script that makes the data, the same every time. Few users have a lot, and most have little.
- **`prices.md`**: the ten pages that people use most, each with the number of queries, blocks and bytes.
- **`NOTES.md`**: the page that's worst, why, and for whom.

### Done when

1. You've found one page whose price grows with the data, and you can show it at two sizes.
2. You've repaired it in your copy, and the number says so.
3. You've read how the project takes changes. If yours is good, offer it to them.

### Hints

Turn on `pg_stat_statements`, or whatever their database has, before you read any code. Be somebody who has nothing, and be somebody who has everything.

## Exercise 2: attachments

People want to send a picture of the printer. That's a new kind of thing: large, written by strangers, and shown to others.

### What you hand in

- **Upload and download** for a ticket, up to 10 MB each and five per ticket.
- **A decision**, on half a page: in the database, or in a directory next to it? What happens to each when the program dies in the middle?
- **Tests** for who may see a picture, and for what happens with a file that isn't what it says.

### Done when

1. Fifty uploads at once don't make the program larger than 200 MB, and Switchyard's p99 from lesson 07 stays where it was.
2. A file with HTML in it that's called `cat.png` is never shown as a page by a browser.
3. When you kill the program during an upload, no half file is ever offered to anybody, and after a restart nothing is left over.

### Hints

Look at what `Content-Type`, `nosniff` and `Content-Disposition` do together. Who deletes a file whose ticket is gone?

## Exercise 3: make "answer" cheap

In lesson 07, a search for a common word took a second, and you put a line in front of it. Now make the search itself better.

### What you hand in

- **A search for agents** that begins with the newest tickets for common words, and with the index for rare ones.
- **A table**: ten words from "in one ticket" to "in all of them", with the time and the blocks of both ways, and of yours.
- **`NOTES.md`**: how you decide which way to take, and when you're wrong.

### Done when

1. No word in your table takes longer than 50 ms.
2. The results are the same as before, for every word. A test compares them.
3. You know a word, or two words together, for which it's still slow.

### Hints

PostgreSQL keeps the most common words of a column in `pg_stats`. How old is that knowledge? You could also begin with the newest tickets, and change your mind after a while.
