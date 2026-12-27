# Self-check · What a compiler sees

| Lesson | Explain from memory |
|---|---|
| 01 | How do you get a graph out of a Python function without reading it? What does a stand-in know, and what not? Name three things that a graph takes for granted. |
| 02 | Which operations can share a loop? What does fusion save, and what does it not save? How does one kernel read a table, a row and a column? |
| 03 | When does joining two groups make a circle? Which values must a fused kernel store? Why can the fused version of a half program be more accurate? |
| 04 | What's a graph break, what's a guard, and what's a recompile? Which Python values become symbols, and which can't? What does a break inside a loop do? |
| 05 | After how many calls does compiling pay? Which programs gain nothing, and why? Which two numbers belong in every benchmark of a compiler? |
| 06 | Where do the three compilers get their graph? What do all three fuse in the block? What does each promise about an input of another size? |

## Rebuild it from memory

Take this function, for a table `x` of 1,000 rows and 512 columns, and a row `w`:

~~~python
def f(x, w):
    y = x * w
    z = y - y.mean(-1, keepdim=True)
    return z * z, y
~~~

Write down its graph. Mark the groups that your fuser would make, and give the reason for every pair that it doesn't join. Which values does each kernel store? How many bytes do the maps move before and after fusion, in float32?

Then say what `torch.compile` does for each of these, and how many graphs you'd have at the end: the function called with 1,000 rows, then 500, then 1, then 1,000 again. And what if somebody adds `print(y.shape)` in the middle? And `print(y.max())`?

Check the first part with `py/traffic.py`, and the second with `graphs` from `py/count.py`.
