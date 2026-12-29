# 00 Before you start

Most programs that people are paid to write look like this one: accounts, a few tables, a list, a search box, and a page. Nobody writes a book about them. But when a system goes down on a Tuesday morning, it's often because one of them asked the database a hundred questions where one was enough.

In this module you'll build a help desk. Customers write tickets, agents answer them. It's small, and it's complete: a database, an API, logins, and one web page. Then you'll break it the way real ones break, and you'll see what it does to Switchyard, which lives in the same database.

You don't have to become a web developer for this. You'll learn what the people who build applications need from the systems underneath, and which of their mistakes will wake you up at night.

You need Go from [Go runtime and reliable services](../../../01-go-runtime-and-reliable-services/README.md), and Docker and PostgreSQL from [Docker and Postgres](../../../03-docker-and-postgres/README.md). The page needs a little HTML and JavaScript. You'll read more of it than you'll write.

## Set up the lab

~~~bash
mkdir ~/desk-lab && cd ~/desk-lab
git init -q
~~~

<!-- file: go.mod -->
~~~text
module desk

go 1.27
~~~

<!-- file: .gitignore -->
~~~text
bin/
run/
.lab.env
~~~

<!-- run: mkdir -p bin run && go version && docker version --format 'Docker {{.Server.Version}}' && curl --version | head -1 -->

~~~bash
mkdir -p bin run
go version
docker version --format 'Docker {{.Server.Version}}'
curl --version | head -1
~~~

~~~text
$ mkdir -p bin run
$ go version
go version go1.27.4 linux/amd64
$ docker version --format 'Docker {{.Server.Version}}'
Docker 29.7.1
$ curl --version | head -1
curl 8.5.0 (x86_64-pc-linux-gnu) libcurl/8.5.0 OpenSSL/3.0.13 zlib/1.3 brotli/1.1.0 zstd/1.5.5 libidn2/2.3.7 libpsl/0.21.2 (+libidn2/2.3.7) libssh/0.10.6/openssl/zlib nghttp2/1.59.0 librtmp/2.3 OpenLDAP/2.6.10
~~~

You need Go 1.27 and curl 7.79 or later. An older curl doesn't send the login's cookie to `localhost`. Port 8090 on your machine has to be free. Commit after each lesson, so you can always see what a lesson has changed.

## What you'll have at the end

~~~text
 browser ── page ─┐
                  ├─ /api ── who are you? ── may you? ── store ── PostgreSQL ── Switchyard's jobs
 curl, tests ─────┘                                                 ▲
                                                200,000 tickets, a million comments
~~~

| Lesson | You'll have | About |
|---|---|---|
| 01 | Three tables that agree with each other, and an API on top | 4 h |
| 02 | Accounts and logins | 4 h |
| 03 | An answer to "who may see this?" for every route | 3 h |
| 04 | Lists and a search that stay fast with 200,000 tickets | 4 h |
| 05 | A page that people use, with their double clicks | 4 h |
| 06 | Five ways in which real applications break, and a test against each | 4 h |
| 07 | A help desk that leaves its neighbours alone, and the gate | 4 h |

Everything runs on your machine. The addresses end in `.test`, so no mail can ever reach anybody.
