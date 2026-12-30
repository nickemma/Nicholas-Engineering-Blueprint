# Gate: the review lab

**Write your review before you read this page.** Each check below is named after the problem it looks for.

`gate/review-lab.sh` checks the [review lab](../review-lab.md): the pull request, reviewed and fixed in your own lab directory.

~~~bash
bash "$blueprint/3-tracks/data-infrastructure/03-a-query-engine/gate/review-lab.sh" "$PWD"
~~~

When its own checks are done, it runs the [module's gate](README.md) on the same code.

## What it checks

1. `REVIEW.md` has at least three findings. Each one is a `##` heading with `[blocking]` or `[nit]` and a `file:line`, followed by a `Reproduce` line and a code block. It checks the shape, not whether you're right. The lab's worked review is for that.
2. **`IS NULL` finds the rows without a partner**, on its own, behind `NOT`, and after two left joins.
3. **`OR` keeps the left join** if a row without a partner can pass.
4. **`ORDER BY ... LIMIT` gives the first rows of the whole answer**, by a column of either side.
5. **`LIMIT` gives as many rows as it should.**
6. **The rule is still there.** With conditions like `b.n > 1`, `b.n = 1 OR b.x > 0.5` or `NOT b.n > 1`, `--explain` shows a plain join.
7. **`engine/tests/left_join.rs` does its job.** It passes on your engine. It fails when the gate damages plans before your rules see them, in three ways: a plain join in spite of `IS NULL`, a plain join in spite of `OR`, and a `LIMIT` that comes before the `ORDER BY`.
8. The [module's gate](README.md) passes on the same code.

All answers are compared with DuckDB's. You may write the rules in any way, and you may drop the one about `LIMIT`. What has to stay: `rules::optimize(plan, catalog)`, the first rule, and the test in `engine/tests/left_join.rs`, which runs the program `engine`.
