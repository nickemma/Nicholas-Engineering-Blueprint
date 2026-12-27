# Gate: the review lab

**Write your review before you read this page.** Each check below is named after the problem it looks for.

`gate/review-lab.sh` checks the [review lab](../review-lab.md): the pull request, reviewed and fixed in your own lab directory.

~~~bash
./tools/lab bash "$blueprint/3-tracks/ml-systems/05-inside-an-inference-engine/gate/review-lab.sh" "$PWD"
~~~

When its own checks are done, it runs the [module's gate](README.md) on the same code.

## What it checks

1. `REVIEW.md` has at least three findings. Each one is a `##` heading with `[blocking]` or `[nit]` and a `file:line`, followed by a `Reproduce` line and a code block. It checks the shape, not whether you're right. The lab's worked review is for that.
2. **A page is reused only after the same beginning.** It asks for a page as the second one of a prompt, after it has been the first one of another.
3. **A prompt that's known to its end gets its answer.** The same prompt of 16, 32 or 48 tokens, twice.
4. **Only tokens that were read are remembered.** Answers that end with their page, and then the next question in the same conversation.
5. **Memories make room for requests.** 30 requests in 30 pages. There may be hardly more evictions than without remembering, and hardly more steps.
6. **A known beginning isn't read again, and every page comes back** after `forget_all()`. Less than half of all tokens may be read.
7. **`check_remember` does its job.** It passes your engine, and one that's right by other means. It fails three broken ones: one that reuses a page after any beginning, one that never answers a known prompt, and one that remembers a token it never read. Not finishing within 90 seconds counts as noticing.
8. The [module's gate](README.md) passes on the same code.

You may change how the memory works. The names of the files, `Remembering` and `forget_all()` have to stay, and what `Engine` offers.
