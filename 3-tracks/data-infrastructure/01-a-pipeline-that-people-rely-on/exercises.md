# Exercises · A pipeline that people rely on

Two separate projects, without solutions. They're optional: the module is done when [its gate](gate/README.md) and the [review lab](review-lab.md)'s gate pass. Copy your lab into a new directory for each.

## Exercise 1: one silent customer

In lesson 09, your biggest customer disappeared for a day, and the audit let it pass. Build a check for each customer. The hard part isn't to notice a missing customer. It's to stay quiet about the small ones, which have days without a job for good reasons.

### What you hand in

- **`sql/silent_customers.sql`**, which lists customers whose day is so unusual that somebody should look.
- **`usage/simulate.py`**, which makes 60 days for 50 customers of very different sizes, and removes a customer's day here and there.
- **`NOTES.md`**: how many removed days you found, how many false alarms there were in the 60 days, and what you chose between the two.

### Done when

1. A missing day of any customer with more than 20 jobs a day on average is always found.
2. There's at most one false alarm in a week.
3. Weekends don't raise alarms, although half of the customers don't work on Sundays.
4. The query says for each alarm how unlikely the day is.

### Hints

If a customer sends 3 jobs a day on average and each comes by itself, how often will there be a day with none? The Poisson distribution answers that in one line. Which past days should a Sunday be compared with? And with 50 customers a day, what does "one in a thousand" mean per week?

## Exercise 2: history from a table that has none

`tenants.csv` shows how things are *today*. If Birch Health moves from Canada to the US, the old row is overwritten, and last year's revenue by country changes. Nobody sends you an event. All you get is the whole file, once a night.

### What you hand in

- **`usage/history.py`**, which takes tonight's file and brings `dim_tenant_history` up to date, with `valid_from` and `valid_to`.
- **`tests/test_history.py`**, with random changes over 40 nights, compared with a list of all nightly files.
- **`NOTES.md`**: what happens to a customer that's missing from tonight's file, and why you decided so.

### Done when

1. For every past night, the history gives back exactly the file of that night.
2. A night without changes writes no rows. Running a night twice changes nothing.
3. A night that was skipped can be brought in later, between two others.
4. A customer that disappears and comes back has two periods, with a gap.

### Hints

Compare the file with the rows that are open, meaning their `valid_to` is in the far future. A `full join` sorts them into new, gone, changed and the same. How do you compare whole rows if some values are `NULL`? For the third point: which two periods does a late night touch?
