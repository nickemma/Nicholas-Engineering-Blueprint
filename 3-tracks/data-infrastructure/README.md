# Track: Data infrastructure and engineering

> About 33 weeks: 25 of its own, plus 8 in shared units · Builds on: the end of the core · Status: ready

## Who it's for

You want to build the systems that answer questions about large amounts of data, and the pipelines that feed them. You'd like to know what happens between `SELECT` and the disk, and why last night's numbers can be trusted.

## Roles it targets

Data Engineer; Analytics Engineer; Data Platform Engineer; Data Infrastructure Engineer; Database Engineer (query engines); Software Engineer, Data. See [career.md](../../career.md).

**You can stop after part 01.** It has what a data engineer does all day: SQL, dimensional tables, Kafka to files, dbt, Airflow, late events, backfills and checks. The parts after it are about the engines underneath, and lead to infrastructure roles.

## Shared units it needs

Skip any you've already done on another track.

- [Kubernetes and delivery](../shared-units/kubernetes-and-delivery/README.md) (6 weeks). The lessons here run without a cluster, but most data platforms don't, and most of these jobs ask for it.
- [Event streams](../shared-units/event-streams/README.md) (2 weeks). Part 01 starts from its log.

Everything runs on a laptop with Docker. No cloud account is needed: the bucket is a container that speaks S3.

## Parts

| Part | What you learn and build |
|---|---|
| [01 A pipeline that people rely on](01-a-pipeline-that-people-rely-on/README.md) | SQL from joins to windows, Kafka to files, facts and dimensions, late events, backfills, dbt, Airflow, and an audit that holds a bad day back |
| [02 Columnar storage](02-columnar-storage/README.md) | A column file format in Rust: encodings, statistics, Bloom filters, hostile files, and real Parquet read byte by byte |
| [03 A query engine](03-a-query-engine/README.md) | From SQL to a plan, batches of columns, hash groups and joins, rules, join order, threads, and more data than memory, with DuckDB as the judge |
| [04 Tables on object storage](04-tables-on-object-storage/README.md) | Snapshots, commits by many writers, columns that change, deletes, compaction, and a real Iceberg table read by hand |
| [05 Many machines](05-many-machines/README.md) | Stages, shuffles, a skewed key, workers that die, and an honest comparison with one good machine |
| [06 Capstone: a small data platform](06-a-small-data-platform/README.md) | All of it together: a promise that's checked every morning, fourteen nights with accidents, and a customer who's forgotten everywhere |

Parts 02–05 build on each other. Part 01 stands alone, and the capstone needs all of them.
