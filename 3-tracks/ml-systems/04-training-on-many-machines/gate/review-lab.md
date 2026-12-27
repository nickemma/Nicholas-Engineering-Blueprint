# Gate: the review lab

**Write your review before you read this page.** Each check below is named after the problem it looks for.

`gate/review-lab.sh` checks the [review lab](../review-lab.md): the pull request, reviewed and fixed in your own lab directory.

~~~bash
./tools/lab bash "$blueprint/3-tracks/ml-systems/04-training-on-many-machines/gate/review-lab.sh" "$PWD"
~~~

When its own checks are done, it runs the [module's gate](README.md) on the same code.

## What it checks

1. `REVIEW.md` has at least three findings. Each one is a `##` heading with `[blocking]` or `[nit]` and a `file:line`, followed by a `Reproduce` line and a code block. It checks the shape, not whether you're right. The lab's worked review is for that.
2. **A checkpoint holds the weights of its own step.** It makes `torch.save` and every write slow, saves, takes three more steps, and compares. `save` also has to return within a quarter of a second.
3. **Leftover files don't count as finished parts.** The folder already has the parts of a job with four ranks that died, and two of the three ranks are slow.
4. **A save that fails is reported, and doesn't count.** One rank's disk is full. On that rank, `save` or `wait` has to raise an error, and there must be no `complete.json`.
5. **`wait()` waits for every save.** A slow save is followed by a quick one, and after `wait` both are complete.
6. **`checkpoint.load()` gets the state back**, with weights and Adam's state.
7. **`check_background` does its job.** It passes your saver, and one that's right by other means. It fails three broken ones: one that writes weights which are still changing, one that writes the note too early, and one that keeps its errors to itself.
8. The [module's gate](README.md) passes on the same code.

You may change how the saver works. The names of the files, `Background(folder, way)`, `save(step)` and `wait()` have to stay, and `background.py` has to write its files with `durable` and `torch.save`.
