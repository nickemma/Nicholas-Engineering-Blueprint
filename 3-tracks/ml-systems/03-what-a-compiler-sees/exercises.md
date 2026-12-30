# Exercises · What a compiler sees

Two separate projects, without solutions. They're optional: the module is done when [its gate](gate/README.md) and the [review lab](review-lab.md)'s gate pass. Neither needs a GPU. Copy `py/`, `tools/` and `requirements.txt` from your lab into a new directory for each, and install the requirements there.

## Exercise 1: fuse into the mean

In your graph, `x * x` is a kernel of its own, and so is `mean` after it. The table of squares travels to memory and back for nothing. Inductor's kernel for the block doesn't do that. Teach your fuser to end a group with a mean: the maps before it run inside the loop that adds up.

### What you hand in

- **`py/fuse.py`**, in which a group may be a chain of maps followed by one `mean`.
- **`py/check_mean.py`**, with its own comparison for functions that end in a mean, and for ones that use the mean again.
- **`NOTES.md`**: the bytes that the block's maps and means move, before and after, and one program for which your rule must not join.

### Done when

1. The block has 7 kernels, and none of them stores the squares.
2. `fuzz.py 1000` agrees on every program, and so does the module's gate.
3. Rows of 1, 7, 1,024 and 5,000 numbers give the right mean to within 1e-5.
4. A value that's squared and also used elsewhere is still right.

### Hints

A mean needs a whole row, and a row may be longer than a block. One program per row with a loop over tiles is the easiest shape, and you've written it for the softmax in the first module. What's the shape of the group's result now, and what's the shape of its loop? `write` assumes that they're the same.

## Exercise 2: one version for every size

In lesson 04, your backend refused the graph that `torch.compile` made for changing sizes. But your kernels get `ROWS` and `COLS` as arguments. So they'd fit any size, if nothing else in `Fused` depended on it.

### What you hand in

- **`py/backend.py`** and whatever else has to change, so that graphs with symbolic sizes are fused and not refused.
- **`py/check_sizes.py`**, which counts graphs and kernels for twenty different numbers of rows.
- **`NOTES.md`**: every place in your code that used a size as a fixed number, and what you did about it.

### Done when

1. Over twenty numbers of rows from 1 to 500, `refused` stays empty, and `backend.graphs` ends at 2 or 3. Say which row count makes the third.
2. Every result agrees with the block to within 1e-5.
3. A row and a column are never confused, not even in a square table.
4. The module's gate still passes.

### Hints

A symbolic size arrives as an input of its own, before the tensor that has it. Comparing two of them asks PyTorch a question, and the answer becomes a guard. Which facts do you really need when you write the kernel: the sizes, or only which of them are 1? And what do you know at the time of the call?
