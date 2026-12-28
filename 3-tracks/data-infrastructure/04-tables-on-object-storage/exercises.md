# Exercises · Tables on object storage

Three separate projects, without solutions. They're optional: the module is done when [its gate](gate/README.md) passes. Copy your lab into a new directory for each.

## Exercise 1: delete without rewriting

In lesson 05, three rows cost a whole file. Write down which rows are gone instead.

### What you hand in

- **Delete files**: for a data file, the numbers of the rows that don't count any more. A manifest says which delete file belongs to which data file.
- **A reader** that leaves these rows out, and `compact`, which gets rid of delete files.
- **`NOTES.md`**: deleting 1, 100 and 10,000 rows out of a million, in both ways. What does the delete cost, and what does every question cost after it?

### Done when

1. The gate still passes, with deletes done in the new way.
2. A second delete on the same file doesn't make every reader read two lists.
3. You can say at which share of deleted rows you'd rewrite the file, with your own numbers.

### Hints

Which statistics in the manifest are still right after some rows are gone, and which are only still *safe*? `count(*)` was free until now. What does it cost if a file has a list of deleted rows? For the commit: which two changes to the same file may both succeed?

## Exercise 2: names for versions

A model was trained on version 812. In a year, somebody will ask for exactly this data.

### What you hand in

- **`tag TABLE NAME VERSION`** and `untag`. `sql --version=NAME` works.
- **`expire`** that keeps tagged versions, and everything they need.
- **`rollback TABLE VERSION`**: a new version with the old content.

### Done when

1. A tagged version survives 1,000 commits and any number of `expire` and `clean`.
2. Two people who give the same name to different versions at the same moment: one of them is told.
3. After a rollback, the log still shows what had happened.

### Hints

Where does a tag live: in the snapshot, or in an object of its own? Think about `expire`, which reads the tags and then deletes, while somebody else writes one. Which of the two has to notice?

## Exercise 3: one folder for each day

Sorting helps, but only within the files that exist. Large tables are also cut into **partitions**: each file has rows of one day only.

### What you hand in

- **A rule in the table**, like "the day of `happened`", which `append` and `compact` follow.
- **`overwrite TABLE DAY FILE...`**, which replaces one day in a single commit, so that a pipeline can load a day again.
- **`NOTES.md`**: what happens to the number of files with 1, 30 and 365 days in one load, and what you'd advise a team that wants to partition by customer.

### Done when

1. A question about one day only opens files of that day, although it only says `happened > ... AND happened < ...`.
2. The rule can be changed from day to hour. Old files stay as they are, and all answers stay right.
3. Loading the same day twice gives it once.

### Hints

The person who asks shouldn't have to know the rule. Who translates? Iceberg calls this *hidden partitioning*. For the second point: is the rule a property of the table, or of each file?
