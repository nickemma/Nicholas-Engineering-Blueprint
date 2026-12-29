# Community benchmarks

You've finished a capstone, and it has numbers. Here you can show them, together with everything that somebody needs to check them.

There are no entries yet. The first one brings the table with it.

## What "verified" means

An entry is verified if **a public CI run of your own repository passes the module's gate**, at the commit you name. [Let CI rerun your gate](ownership/rerun-your-gate.md) shows how to set that up, in about an hour.

That proves your program is right. It doesn't prove your speed, because a CI machine is slow and is never the same twice. So the speed comes from your own computer, and everybody can see which computer that was.

## The rules

- **No ranking between machines.** A laptop and a server with 64 cores have nothing to tell each other. Entries are sorted by date. What's worth comparing is your system with a known one, such as Envoy, Kafka, DuckDB or llama.cpp, on the same machine and in the same run.
- **Your number comes with its conditions:** the processor and its cores, the memory, the disk, the operating system, the load, how long it ran, and how often.
- **A median of at least five runs,** with the lowest and the highest. One good run isn't a result.
- **The bad number belongs in it.** Say where your system loses, and why you think so.
- **Everything to repeat it is in your repository:** one command, and the raw output of your runs.

## How to submit

Open a pull request that adds a row to this file:

| Column | Example |
|---|---|
| Date | 2027-02-14 |
| Who | your GitHub name, with a link |
| What | Storage engines, capstone: the key-value store |
| Gate | a link to the green run, and the commit |
| Result | YCSB A, 3 nodes: 41,200 operations/s (38,900 to 42,700), p99 6.1 ms |
| Compared with | etcd 3.6 on the same machine: 17,800 operations/s |
| Machine | Ryzen 7 5800H, 8 cores, 16 GB, NVMe, Ubuntu 24.04 |
| Where it loses | scans: four times slower than RocksDB |

The numbers in this example are made up. Yours are checked by reading: somebody runs your command, on another machine, and looks at whether the story holds.
