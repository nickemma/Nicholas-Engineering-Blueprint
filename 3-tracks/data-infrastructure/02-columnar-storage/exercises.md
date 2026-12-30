# Exercises · Columnar storage

Three separate projects, without solutions. They're optional: the module is done when [its gate](gate/README.md) passes. Copy your lab into a new directory for each.

## Exercise 1: one bad clock

In lesson 07, one event in 100,000 with a wrong time nearly doubled your column. Parquet hardly noticed. Make your format as calm.

### What you hand in

- **A new way for integers** in `encode.rs` and `py/colfile.py`, described in `FORMAT.md`.
- **`colfile/src/bin/strange.rs`**, which measures columns with 0, 1, 10, 100 and 1,000 strange values among 100,000, in the old way and the new one.
- **`NOTES.md`**: which design you chose, what you measured, and what it costs when reading.

### Done when

1. With one strange value in 100,000, the column grows by less than 1 percent.
2. Without strange values, it's at most 2 percent larger than before.
3. Unpacking stays within 1.5 times the time of the old way.
4. The module's gate still passes.

### Hints

There are two known roads. Parquet cuts the column into small blocks with a width each. Others choose a width that fits *most* values, and store the few that don't fit in a list, with their places. How do you find the best width without trying all of them on all values? Counting how many bits each value needs takes one pass.

## Exercise 2: labels in the file

Lesson 05 turned lists into flat columns, but the file can't store them. Add the type "list of texts".

### What you hand in

- **The new type** in `FORMAT.md`, in the writer, and in both readers. In Python, it becomes an Arrow list.
- **`NOTES.md`**: lengths or levels, and why. What do low and high mean for a list, and what does the Bloom filter answer?

### Done when

1. Random rows come back, with all four kinds of nothing kept apart, in Rust and in Python.
2. DuckDB answers "how many jobs have the label `gpu`" from your file.
3. That question skips groups in which no job has the label.
4. Hostile lists do no harm: negative lengths, lengths that don't add up, a list that goes on after the last row.
5. A reader without lists refuses such a file.

### Hints

What must hold between the number of rows, the sum of the lengths, and the number of labels? Check it before you use any of them. For the third point: which column do the bounds and the filter belong to?

## Exercise 3: a fuzzer that watches

Your test in lesson 06 changes bytes blindly. [`cargo-fuzz`](https://rust-fuzz.github.io/book/cargo-fuzz.html) sees which lines run, and keeps every input that reaches a new one.

### What you hand in

- **A fuzz target** that gives bytes to `decode`, and one that gives them to `Reader::open`.
- **`NOTES.md`**: what it found, how long it took for each, and a proof that it can find something: put three of the bugs from lesson 06 back, and note the time until each is found.

### Done when

1. Both targets run for an hour without a finding.
2. Every input that ever crashed is a file in the repo, and `cargo test` reads all of them.
3. You know which lines of `encode.rs` were never reached, and why.

### Hints

Checksums stop a fuzzer: it can't guess them. Let the target calculate them, like the gate does. Give it good files to start from, one for each encoding. It needs a nightly compiler. How do you keep that away from the rest of the lab?
