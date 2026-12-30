# Gate · Columnar storage

First do the job from [lesson 07](../lessons/07-against-parquet.md#a-format-thats-in-use): make floats with few decimals small, without breaking a file or a reader that's already out there. Then, from your lab directory, run:

~~~bash
bash "$blueprint/3-tracks/data-infrastructure/02-columnar-storage/gate/run.sh" "$PWD"
~~~

`$blueprint` is your clone of the Blueprint. The gate works on a copy in a temporary directory, with data of its own, and takes about a minute. The first line of its output names the seed. To repeat a run, set it: `GATE_SEED=7 bash ...`.

| Check | Passing result |
|---|---|
| Every bit | Random columns of all types come back with the same bits, `NaN`, `-0.0` and `0.1 + 0.2` included |
| Small floats | 100,000 amounts below 1,000, with 0, 1, 2, 3 or 4 decimals, take less than 320 kB |
| Nothing hidden | No bound and no Bloom filter says "certainly not" about a value that's there |
| Hostile files | 30,000 files with damaged chunks and footers, and right checksums: an error or a column of the right length, never more than 256 MB at once |
| Old files | Rust and Python read a file that follows the `FORMAT.md` from lesson 06 to the letter, in ways that your own writer never used |
| New files | Your Python reader finds the same in a new file as Rust does. The *old* Python reader finds the same, or refuses |
| Planted bugs | Seven bugs, one at a time, are caught: a bound that was cut, a letter cut in half, a claim that's believed |

You may change how things work inside. These have to stay, because the gate and the next modules use them: the names in `column.rs`, `Writer` with `new`, `bloom`, `write` and `finish`, `Reader` with `open`, `read`, `may_have`, `may_equal` and `footer`, and in Python `File` with `schema`, `groups` and `read`. In the footer, offset, length and CRC of a chunk stay next to each other.
