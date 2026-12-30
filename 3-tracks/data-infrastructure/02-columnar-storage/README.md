# 02 Columnar storage

> Data infrastructure and engineering track · Time 3–4 weeks at 12–15 hours a week · Builds on [Rust for systems](../../../2-core/05-rust-for-systems/README.md) · Status ready

## What you'll build

A file format for tables, in Rust. Ten million events that take 600 MB as rows take 52 MB in it, and a question about one hour reads 1 MB of them. A reader in Python, written from your description alone, hands the files to DuckDB.

You'll see where the size of a table comes from, why some questions cost nothing, and how a file of a few hundred bytes can ask your program for 16 GB of memory. Then you take a real Parquet file apart by hand, down to single bits.

The [query engine](../03-a-query-engine/README.md) and the [tables on object storage](../04-tables-on-object-storage/README.md) read and write this format.

Start with [Before you start](lessons/00-before-you-start.md).

## Lessons

| Week | # | Lesson | What you'll build and check |
|---|---|---|---|
| 1 | 01 | [Rows and columns on disk](lessons/01-rows-and-columns-on-disk.md) | The same events in two layouts. Count the bytes that one question reads. |
| 1 | 02 | [A file format of your own](lessons/02-a-file-format-of-your-own.md) | Groups, chunks, a footer that's read first, checksums and nulls. |
| 2 | 03 | [Encodings](lessons/03-encodings.md) | Bit packing, deltas, runs and dictionaries. Let the numbers choose. |
| 2 | 04 | [Skip what can't match](lessons/04-skip-what-cant-match.md) | Bounds, sort order and Bloom filters. A bound that hides a row. |
| 3 | 05 | [Lists inside a row](lessons/05-lists-inside-a-row.md) | Lengths against levels, and four kinds of nothing. |
| 3 | 06 | [Files you can't trust](lessons/06-files-you-cant-trust.md) | A description, a second reader, and 150,000 hostile inputs. |
| 4 | 07 | [Against Parquet](lessons/07-against-parquet.md) | Real Parquet bytes by hand. Then change a format that's in use. |

## The gate

- Make floats with few decimals small. No lesson shows you how.
- Send random columns there and back, and compare every bit.
- Read files that were written before your change, and give new files to the old reader.
- Damage 30,000 files, with right checksums.
- Plant seven bugs, one at a time. Each must be caught.

[Run the gate](gate/README.md)

## What good looks like

What this module's skills look like at three levels of experience. The gate checks what you built. Use these rows to judge how well you understand it and what to aim for next.

| Level | Here, you can… |
|---|---|
| Junior | Say why a column store reads less, and what a footer, a row group and a chunk are. |
| Intermediate | Look into a Parquet file at work, say why it's too large or why nothing is skipped, and fix the writer or the sort order. |
| Senior | Design a format that can change: versions, limits, a description that others can build from, and tests that show what a hostile file can do. |

## Practice

- Put lists into the file, make one bad clock cheap, and let a fuzzer look for what you missed. [Exercises](exercises.md)
- Answer the questions from memory before you look. [Self-check](self-check.md)
