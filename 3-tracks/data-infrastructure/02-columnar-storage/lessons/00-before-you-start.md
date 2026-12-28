# 00 Before you start

In [the pipeline module](../../01-a-pipeline-that-people-rely-on/README.md), DuckDB added up 26,000 amounts in a few milliseconds, and it would have done the same for 26 million in less than a second. A program that reads the same numbers from a CSV file needs minutes. Most of that difference isn't clever code. It's **where the bytes are**: the numbers that belong together lie next to each other on the disk, squeezed into as few bits as they need, and with notes on what's where, so that most of the file is never read.

In this module you'll build a file format that does this, in Rust. At the end you'll open a real Parquet file with your own few lines, and recognise nearly everything in it. The two modules that follow, the query engine and the tables on object storage, read and write *your* format.

You need [Rust foundations](../../../../2-core/04-rust-foundations/README.md) and [Rust for systems](../../../../2-core/05-rust-for-systems/README.md) from the core. From the pipeline module you need nothing but the story.

## Set up the lab

~~~bash
export blueprint=$(pwd)
mkdir -p ~/table-lab/colfile/src && cd ~/table-lab
~~~

The lab is a Cargo workspace, because the next modules will add crates to it. Create these files:

<!-- file: Cargo.toml -->
~~~toml
[workspace]
members = ["colfile"]
resolver = "3"

[workspace.lints.clippy]
all = { level = "warn", priority = -1 }

[profile.release]
debug = "line-tables-only"  # so that a profiler can name the lines
~~~

<!-- file: colfile/Cargo.toml -->
~~~toml
[package]
name = "colfile"
version = "0.1.0"
edition = "2024"

[lints]
workspace = true
~~~

<!-- file: .gitignore -->
~~~text
/target/
/data/
/.venv/
__pycache__/
~~~

You also need `strace`, which you've used since Foundations, and [`uv`](https://docs.astral.sh/uv/) for some Python in lessons 06 and 07.

<!-- run: strace -V | head -1 && uv --version > /dev/null -->

~~~bash
strace -V | head -1 && uv --version > /dev/null
~~~

Make the directory a Git repository, and commit as you finish each lesson.

**How this guide works.** Type the code; don't paste it. A replay in the Blueprint's CI rebuilds every file from these pages and runs the same checks. File sizes and byte counts should match ours. Times won't: ours come from an 8-core AMD Ryzen 7 PRO 5850U laptop with an NVMe disk, under WSL.
