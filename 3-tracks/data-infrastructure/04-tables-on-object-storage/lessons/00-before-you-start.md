# 00 Before you start

Your engine reads files, and nobody ever changes them. Real tables change all the time: new rows arrive every minute, a customer wants to be deleted, somebody adds a column, and all the while people ask questions. In a database, one program watches over all that. In a **data lake**, there's no such program. There's only a bucket full of files, and twenty programs that read and write them, without knowing each other.

What holds that together is a **table format**, like Apache Iceberg or Delta Lake. In this module you'll build one: about 500 lines of Rust that turn a bucket into tables, with safe commits, old versions, columns that can be renamed, deletes, and a way to clean up. Your query engine reads them. At the end, you take a real Iceberg table apart by hand, and find your own ideas in it.

You need [A query engine](../../03-a-query-engine/README.md): this module goes on in the same lab.

## Set up the lab

<!-- continue: ../../03-a-query-engine -->

~~~bash
export blueprint=$(pwd)   # in your clone of the Blueprint
cd ~/table-lab
~~~

A new crate, and one library that speaks to S3, to its relatives, and to a plain directory with the same functions:

<!-- edit: Cargo.toml -->
~~~toml
members = ["colfile", "engine"]
~~~
~~~toml
members = ["colfile", "engine", "lake"]
~~~

<!-- file: lake/Cargo.toml -->
~~~toml
[package]
name = "lake"
version = "0.1.0"
edition = "2024"

[dependencies]
colfile = { path = "../colfile" }
object_store = { version = "0.14", features = ["aws"] }
tokio = { version = "1", features = ["rt-multi-thread"] }

[lints]
workspace = true
~~~

<!-- file: lake/src/lib.rs -->
~~~rust
//! Tables on object storage.
~~~

## A bucket on your laptop

[SeaweedFS](https://github.com/seaweedfs/seaweedfs) is an open-source object store that speaks S3's language. You know it from [Kubernetes and delivery](../../../shared-units/kubernetes-and-delivery/README.md), where it kept your backups. The names and keys go into a file, since you'll need them in every new terminal:

<!-- file: store.env -->
~~~bash
export AWS_ENDPOINT=http://127.0.0.1:18333 AWS_ACCESS_KEY_ID=lab AWS_SECRET_ACCESS_KEY=lab-secret AWS_REGION=us-east-1 AWS_ALLOW_HTTP=true
~~~

<!-- run: docker rm -f lab-store > /dev/null 2>&1; docker run -d --name lab-store -p 127.0.0.1:18333:8333 --memory 1g -e AWS_ACCESS_KEY_ID=lab -e AWS_SECRET_ACCESS_KEY=lab-secret chrislusf/seaweedfs:4.57 mini -dir=/data -bucket=lake -webdav=false -admin.ui=false > /dev/null && . ./store.env && for i in $(seq 60); do curl -sf -o /dev/null --aws-sigv4 aws:amz:us-east-1:s3 --user lab:lab-secret $AWS_ENDPOINT/lake && break; sleep 1; done; curl -sf -o /dev/null -w '%{http_code}\n' --aws-sigv4 aws:amz:us-east-1:s3 --user lab:lab-secret $AWS_ENDPOINT/lake -->

~~~bash
docker run -d --name lab-store -p 127.0.0.1:18333:8333 --memory 1g -e AWS_ACCESS_KEY_ID=lab -e AWS_SECRET_ACCESS_KEY=lab-secret \
  chrislusf/seaweedfs:4.57 mini -dir=/data -bucket=lake -webdav=false -admin.ui=false
. ./store.env
sleep 10
curl -s -o /dev/null -w '%{http_code}\n' --aws-sigv4 aws:amz:us-east-1:s3 --user lab:lab-secret $AWS_ENDPOINT/lake   # 200: it's there
~~~

It listens on your own machine only. It has no volume, so `docker rm -f lab-store` throws everything away. If your laptop has restarted, use `docker start lab-store`.

**How this guide works.** Type the code; don't paste it. A replay in the Blueprint's CI rebuilds every file from these pages and runs the same checks. Counts of rows and requests should match ours. Times and random names won't: ours come from an 8-core AMD Ryzen 7 PRO 5850U laptop under WSL.

[Lesson 01](01-what-a-bucket-promises.md) asks the bucket what it promises, and what it doesn't.
