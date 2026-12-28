# Gate: the review lab

**Write your review before you read this page.** Each check below is named after the problem it looks for.

`gate/review-lab.sh` checks the [review lab](../review-lab.md): the pull request, reviewed and fixed in your own lab directory.

~~~bash
bash "$blueprint/3-tracks/data-infrastructure/01-a-pipeline-that-people-rely-on/gate/review-lab.sh" "$PWD"
~~~

When its own checks are done, it runs the [module's gate](README.md) on the same code.

## What it checks

1. `REVIEW.md` has at least three findings. Each one is a `##` heading with `[blocking]` or `[nit]` and a `file:line`, followed by a `Reproduce` line and a code block. It checks the shape, not whether you're right. The lab's worked review is for that.
2. **The clock doesn't matter.** `python -m usage.totals`, run today without an argument, gives the totals of November's events.
3. **Running it again changes nothing.**
4. **A late job is counted**, whatever its day.
5. **Addresses don't multiply.** One customer has three, and one has none. Both have the right totals.
6. **Money is a whole number.** `amount` counts micros, and equals the sum in `fact_usage`.
7. **`tests/test_totals.py` does its job.** It passes your totals, and others that are right. It fails three broken versions: one that counts a day twice, one that misses late jobs, and one that multiplies by addresses.
8. The [module's gate](README.md) passes on the same code.

You may change how the totals are made. What has to stay: `python -m usage.totals`, the function `update(db, day=None)`, and a table or view `totals` with the columns `tenant`, `month`, `email`, `jobs`, `units` and `amount`, where `amount` is in micros.
